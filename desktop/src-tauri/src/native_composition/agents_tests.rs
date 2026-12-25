//! FN-3's composition: the registry tier answers its routes and relays every
//! other family; the run runtime composes only with every owner, refuses
//! with any one missing, and then answers one request per route family
//! through the real adapter. Owners are synthetic doubles over temporary
//! profiles; no provider, CLI or real account is touched.
use super::*;
use crate::native_route_extensions::agents::AgentIngress;
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest},
    session::{AdmittedSession, SessionSource},
};
use codevalanche_agent_runtime::{
    actors::{parked::RetainedHandoffAuthority, ActorResult},
    http::{
        metadata::{
            commands::{CommandAdapter, CommandFacts, CommandLease, CommandRequest, CommandService},
            companion::{CompanionFacts, CompanionService},
            permissions::{PermissionFacts, PermissionLease, PermissionSelection, PermissionService},
        },
        prediction_service::{PredictionNativeOwner, ReadyPredictionEngine},
    },
    ports::{AcquireModel, MetadataQuery, ModelAdmission, ModelFacts, ModelReservation},
    runtime::{
        accepted_material::{ImageSupport, ImageSupportOwner},
        quota::{QuotaEffectMark, QuotaNativeOwner, QuotaRoots},
        AdmissionGuard, AdmissionRequest, ArchiveDeletion, MutationEvidence, NativeActorPlan,
        NativeEffectResult, NativeToolRequest, RunReservation, RunScope, TranscriptWrite,
    },
    AgentContext, AgentError, AgentResult,
};
use codevalanche_projects::{
    files::AgentMutationScope,
    recovery::{InventoryScope, RecoveryStopReceipt, StopInventory},
    registry,
    snapshots::CheckpointRuntimeSources,
};
use serde_json::json;
use std::{path::Path, time::Instant};

const TENANT: &str = "local-dev";
const USER: &str = "local-user";

fn refuse<T>() -> AgentResult<T> {
    Err(AgentError::new(409, "fixture_unavailable", "fixture_unavailable"))
}
fn refuse_projects<T>() -> ProjectsResult<T> {
    Err(ProjectsError::new(409, "fixture_unavailable", "fixture_unavailable"))
}

pub(crate) struct Fixture {
    _temp: tempfile::TempDir,
    pub(crate) profile: PathBuf,
    storage: PathBuf,
    pub(crate) home: PathBuf,
    pub(crate) workspace: String,
    pub(crate) root: PathBuf,
}
impl Fixture {
    pub(crate) fn new() -> Self {
        let base = std::env::var_os("FN3_TEST_ROOT").map(PathBuf::from).unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.fn3-tools/test-profiles")
        });
        std::fs::create_dir_all(&base).unwrap();
        let temp = tempfile::tempdir_in(base.canonicalize().unwrap()).unwrap();
        let profile = temp.path().join("profile");
        let storage = temp.path().join("workspaces");
        let home = temp.path().join("home");
        for dir in [&profile, &storage, &home] {
            std::fs::create_dir_all(dir).unwrap();
        }
        // The app gets both without the `\\?\` of `canonicalize`, and refuses a profile spelled
        // another way than on disk. A project's folder keeps it, as in the app.
        let (profile, home) = (dunce::canonicalize(profile).unwrap(), dunce::canonicalize(home).unwrap());
        let ctx = ProjectsContext {
            storage_root: storage.clone(),
            profile_dir: profile.clone(),
            home_dir: home.clone(),
            tenant_id: TENANT.into(),
            owner_id: USER.into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: None,
        };
        let made = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Agent fixture"}))
            .unwrap();
        let workspace = made["workspace"]["id"].as_str().unwrap().to_owned();
        let root = PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
        Self { _temp: temp, profile, storage, home, workspace, root }
    }
    pub(crate) fn base(&self) -> ProjectsContext {
        ProjectsContext {
            storage_root: self.storage.clone(),
            profile_dir: self.profile.clone(),
            home_dir: self.home.clone(),
            tenant_id: String::new(),
            owner_id: String::new(),
            now: String::new(),
            authorization: None,
        }
    }
    pub(crate) fn ingress(&self, services: AgentServices) -> AgentIngress {
        AgentIngress::new(self.base(), Arc::new(services))
    }
}

pub(crate) struct Answer {
    pub(crate) status: u16,
    pub(crate) body: Value,
    pub(crate) headers: Vec<(String, String)>,
    stream_opened: bool,
}
fn send_as(
    ingress: &AgentIngress,
    method: &str,
    target: &str,
    expires_at_ms: i64,
    extra: &[(&'static str, &'static str)],
) -> Result<Answer, &'static str> {
    send_body_as(ingress, method, target, expires_at_ms, extra, &[])
}

fn send_body_as(
    ingress: &AgentIngress,
    method: &str,
    target: &str,
    expires_at_ms: i64,
    extra: &[(&'static str, &'static str)],
    body: &[u8],
) -> Result<Answer, &'static str> {
    let session = AdmittedSession {
        tenant_id: TENANT.into(),
        user_id: USER.into(),
        provider: "local-dev".into(),
        source: SessionSource::LocalDev,
        jti: "fixture-jti".into(),
        issued_at_ms: 0,
        expires_at_ms,
        source_version: None,
        account_subject: None,
    };
    let method = ::http::Method::from_bytes(method.as_bytes()).unwrap();
    let uri: ::http::Uri = target.parse().unwrap();
    let mut headers = ::http::HeaderMap::new();
    headers.insert("content-type", "application/json".parse().unwrap());
    for (name, value) in extra {
        headers.insert(*name, value.parse().unwrap());
    }
    if !ingress.matches(uri.path()) {
        return Err("not_matched");
    }
    let request = ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "", session: &session, body };
    let (answer, stream) = match ingress.serve_stream(&request) {
        Some(streamed) => streamed?,
        None => (ingress.serve(&request)?, None),
    };
    Ok(Answer {
        stream_opened: stream.is_some(),
        status: answer.status,
        headers: answer.headers.clone(),
        body: if answer.body.is_empty() { Value::Null } else { serde_json::from_slice(&answer.body).unwrap() },
    })
}
pub(crate) fn send(ingress: &AgentIngress, method: &str, target: &str) -> Result<Answer, &'static str> {
    send_as(ingress, method, target, i64::MAX, &[])
}
fn ok(ingress: &AgentIngress, target: &str) -> Value {
    let answer = send(ingress, "GET", target).unwrap_or_else(|reason| panic!("GET {target} relayed: {reason}"));
    assert_eq!(answer.status, 200, "GET {target}: {}", answer.body);
    answer.body
}

#[test]
fn disconnected_browser_get_releases_its_waiter_without_unregistering_the_client() {
    use crate::native_composition::agents_owners_browser::{BrokerBrowserOwner, EmbeddedBrowserBroker};
    use crate::proxy::http_ingress::client_gone::{self, Watch};
    use std::{sync::mpsc, thread, time::Duration};

    let fixture = Fixture::new();
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    let mut services = registry_tier();
    services.workspace = Some(WorkspaceRoutes {
        runtime: Arc::new(WorkspaceRuntime::new(WorkspaceServices {
            conversations: Arc::new(Unbound),
            browser: Arc::new(BrokerBrowserOwner { broker: broker.clone() }),
            computer: Arc::new(Unbound),
            harness: Arc::new(Unbound),
            turns: Arc::new(Unbound),
            queue: Arc::new(Unbound),
        })),
        owned: BTreeSet::from(["browser-agent"]),
    });
    let ingress = Arc::new(fixture.ingress(services));
    let route = codevalanche_agent_runtime::http::routes::ROUTES
        .iter()
        .find(|route| route.path.rsplit('/').next() == Some("browser-agent"))
        .unwrap()
        .path
        .replace("[workspaceId]", &fixture.workspace);
    let registration = send_body_as(
        &ingress,
        "POST",
        &route,
        i64::MAX,
        &[],
        br#"{"action":"register","clientId":"fixture-client"}"#,
    )
    .unwrap();
    assert_eq!(registration.status, 200);

    let held_route = format!("{route}?clientId=fixture-client&waitMs=25000");
    let watch = Watch::new();
    let flag = watch.flag();
    let (answer_tx, answer_rx) = mpsc::channel();
    let worker = {
        let ingress = ingress.clone();
        thread::spawn(move || {
            let result = client_gone::serving(flag, || send(&ingress, "GET", &held_route));
            assert!(answer_tx.send(result).is_ok());
        })
    };
    let entered = broker.wait_for_waiter_for_testing(&fixture.workspace, "fixture-client", Duration::from_secs(2));
    drop(watch);
    let answer = answer_rx.recv_timeout(Duration::from_secs(2));
    if !entered || answer.is_err() {
        // Release the worker even when running the regression against the old bridge.
        broker.unregister(&fixture.workspace, "fixture-client");
    }
    worker.join().unwrap();

    assert!(entered, "the admitted GET must reach the native broker");
    let answer = answer.expect("a disconnected GET must exit before the broker's 25 s budget").unwrap();
    assert_eq!(answer.status, 200);
    assert_eq!(answer.body, json!({"ok":true,"commands":[]}));
    assert!(broker.waiters_for_testing().is_empty());
    assert_eq!(broker.client(&fixture.workspace), Some(("fixture-client".into(), false)));
    let next = ok(&ingress, &format!("{route}?clientId=fixture-client&waitMs=0"));
    assert_eq!(next, json!({"ok":true,"commands":[]}));
}

#[test]
fn the_registry_tier_answers_its_routes_and_relays_every_other_family() {
    let fixture = Fixture::new();
    let ingress = fixture.ingress(registry_tier());
    let base = format!("/api/codevalanche/workspaces/{}", fixture.workspace);

    let manifest = ok(&ingress, &format!("{base}/agent-tools/manifest"));
    assert_eq!(manifest["ok"], true);
    assert_eq!(manifest["workspaceId"], fixture.workspace.as_str());
    assert_eq!(ok(&ingress, &format!("{base}/agent-tools/history"))["ok"], true);
    assert_eq!(ok(&ingress, &format!("{base}/agent-tools"))["ok"], true);
    assert_eq!(ok(&ingress, &format!("{base}/ai-review-decisions"))["ok"], true);
    // The legacy spelling reaches the same handler.
    let legacy = ok(&ingress, &format!("/api/creator/workspaces/{}/agent-tools/manifest", fixture.workspace));
    assert_eq!(legacy["workspaceId"], fixture.workspace.as_str());
    let limits = ok(&ingress, "/api/codevalanche-desktop/agent/chat-attachments");
    assert_eq!(limits, json!({"ok":true,"limits":{"maxBytes":10485760,"maxCount":12}}));

    // Tails whose owner is not live, and every family the tier lacks, relay.
    for tail in adapter::OWNER_TAILS {
        let path = if *tail == "harness-turn" {
            format!("{base}/conversations/default/harness-turn")
        } else {
            format!("{base}/{tail}")
        };
        assert!(send(&ingress, "GET", &path).is_err(), "{path}");
    }
    for path in [
        "/api/codevalanche-desktop/agent/runs",
        "/api/codevalanche-desktop/agent/running",
        "/api/codevalanche-desktop/agent/runs/run_1",
        "/api/codevalanche-desktop/agent/runs/run_1/events/stream",
        "/api/codevalanche-desktop/permissions",
        "/api/codevalanche-desktop/harness-commands",
        "/api/codevalanche-desktop/composer-prediction",
        "/api/codevalanche-desktop/prompt-queue/tick",
    ] {
        assert!(send(&ingress, "GET", path).is_err(), "{path}");
    }
    // Not an FN-3 route at all.
    assert!(!ingress.matches("/api/codevalanche/workspaces"));
}

#[test]
fn admission_keeps_the_session_identity_and_refuses_a_lapsed_session() {
    let fixture = Fixture::new();
    let ingress = fixture.ingress(registry_tier());
    let path = format!("/api/codevalanche/workspaces/{}/agent-tools/manifest", fixture.workspace);
    let lapsed = send_as(&ingress, "GET", &path, 1, &[]).unwrap();
    assert_eq!(lapsed.status, 403, "{}", lapsed.body);
    let browser = send_as(&ingress, "GET", &path, i64::MAX, &[("x-browser-workspace-policy", "1")]).unwrap();
    assert_eq!(browser.status, 403, "{}", browser.body);
    // An unregistered workspace is refused, never answered as empty.
    let missing = send(&ingress, "GET", "/api/codevalanche/workspaces/ws_absent/agent-tools/manifest").unwrap();
    assert!(missing.status >= 400 && missing.status < 500, "{}", missing.body);
}

#[test]
fn the_flag_off_composes_nothing_and_node_keeps_the_journal() {
    let mut values = BTreeMap::from([(adapter::FLAG.to_owned(), "0".to_owned())]);
    compose_at_boot(&mut values, None, Arc::new(|_| {}));
    assert_eq!(values.get(OWNER_ENV).map(String::as_str), Some("node"));
}

#[test]
fn production_owners_leave_the_run_runtime_uncomposed() {
    let fixture = Fixture::new();
    let values = BTreeMap::from([(
        "CODEVALANCHE_AGENT_EVENT_LOG_ROOT".to_owned(),
        fixture.profile.join("journal").to_string_lossy().into_owned(),
    )]);
    let owners = live_owners(&values);
    let missing = owners.missing();
    for live in [
        "journal", "actors", "conversations", "queue", "receipts", "materials", "plans", "effects", "host",
        "artifacts", "lifecycle", "checkpoint", "run_preparation",
    ] {
        assert!(!missing.contains(&live), "{live}");
    }
    for slot in ["ai", "quota"] {
        assert!(missing.contains(&slot), "{slot}");
    }
    assert!(compose_runtime(owners).is_none());
    // No journal was opened for a runtime that did not compose.
    assert!(!fixture.profile.join("journal").exists());
}

// ---- synthetic owners for a complete run runtime ----------------------

struct D {
    root: PathBuf,
}
struct Guard;
impl AdmissionGuard for Guard {}
impl NativeAiPort for D {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        refuse()
    }
    fn acquire(&self, _: &AgentContext, _: &AcquireModel) -> AgentResult<ModelAdmission> {
        refuse()
    }
}
impl NativeRunHost for D {
    fn lock_admission(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        Ok(Box::new(Guard))
    }
    fn reserve(&self, _: &AgentContext, _: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        refuse()
    }
    fn recover(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        refuse()
    }
    fn retained_handoff(&self, _: &AgentContext, _: &dyn RunReservation, _: &dyn RunReservation) -> AgentResult<Box<dyn RetainedHandoffAuthority>> {
        refuse()
    }
}
impl ConversationOwner for D {
    fn archive_deletions(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        Ok(vec![])
    }
    fn read_scope(&self, ctx: &AgentContext, w: &str, c: Option<&str>, k: Option<&str>) -> AgentResult<RunScope> {
        self.resolve(ctx, w, c, k)
    }
    fn resolve(&self, ctx: &AgentContext, w: &str, c: Option<&str>, _: Option<&str>) -> AgentResult<RunScope> {
        Ok(RunScope {
            tenant_id: ctx.projects.tenant_id.clone(),
            actor_id: ctx.projects.owner_id.clone(),
            workspace_id: w.into(),
            workspace_root: self.root.clone(),
            conversation_id: c.unwrap_or("default").into(),
        })
    }
    fn persist(&self, _: &AgentContext, _: &TranscriptWrite) -> AgentResult<()> {
        refuse()
    }
}
impl RunQueue for D {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        refuse()
    }
    fn pause(&self, _: &AgentContext, _: &RunScope) -> AgentResult<()> {
        refuse()
    }
    fn wake(&self, _: &RunScope) {}
}
impl ActorPlanOwner for D {
    fn prepare(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, _: &NativeToolRequest) -> AgentResult<NativeActorPlan> {
        refuse()
    }
    fn observe_result(&self, _: &AgentContext, _: &RunScope, _: &NativeToolRequest, _: &dyn ModelReservation, _: &ActorResult) -> AgentResult<()> {
        refuse()
    }
}
impl NativeEffectOwner for D {
    fn execute(&self, _: &AgentContext, _: &RunScope, _: &NativeToolRequest) -> AgentResult<NativeEffectResult> {
        refuse()
    }
}
impl NativeRunArtifacts for D {
    fn observe_retained_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Option<Value>> {
        refuse()
    }
    fn close_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Value> {
        refuse()
    }
    fn read_diff(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Value> {
        refuse()
    }
    fn read_mutation_evidence(&self, _: &AgentContext, _: &RunScope, _: &str, _: &Value) -> AgentResult<MutationEvidence> {
        refuse()
    }
}
impl ImageSupportOwner for D {
    fn supports_images(&self, _: &AgentContext, _: &ModelFacts) -> AgentResult<ImageSupport> {
        Ok(ImageSupport::Unknown)
    }
}
impl QuotaNativeOwner for D {
    fn roots(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<QuotaRoots> {
        refuse()
    }
    fn watermark(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Box<dyn QuotaEffectMark>> {
        refuse()
    }
    fn readiness(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<Value> {
        refuse()
    }
}
impl LifecycleNativeHost for D {
    fn reserve_project(&self, _: &ProjectsContext, _: &ProjectLifecycleScope) -> ProjectsResult<Box<dyn codevalanche_agent_runtime::runtime::lifecycle::NativeProjectGuard>> {
        refuse_projects()
    }
    fn reserve_mutation(&self, _: &ProjectsContext, _: &AgentMutationScope, _: &RunScope, _: &Value) -> ProjectsResult<Box<dyn codevalanche_agent_runtime::runtime::lifecycle::NativeMutationGuard>> {
        refuse_projects()
    }
    fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
        refuse_projects()
    }
    fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
        refuse_projects()
    }
    fn stop_inventory(&self, _: &ProjectsContext, _: Option<&str>) -> StopInventory {
        StopInventory { scope: Some(InventoryScope::None), unavailable_reason: Some("fixture".into()) }
    }
    fn stop_and_prove_closure(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<RecoveryStopReceipt> {
        refuse_projects()
    }
}
impl CheckpointRuntimeOwner for D {
    fn checkpoint_runtime_sources(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<CheckpointRuntimeSources> {
        refuse_projects()
    }
}
impl RunPreparationOwner for D {
    fn prepare_projects(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<()> {
        Ok(())
    }
}
impl PermissionFacts for D {
    fn catalog_harness(&self, _: &AgentContext, _: &str, _: &str) -> AgentResult<Option<PermissionSelection>> {
        refuse()
    }
    fn lease(&self, _: &AgentContext, _: &str, _: &str, _: &str, _: &str, _: &AtomicBool, _: Instant) -> AgentResult<Arc<dyn PermissionLease>> {
        refuse()
    }
    fn gemini_plan_enabled(&self, _: &AgentContext, _: &str) -> AgentResult<bool> {
        refuse()
    }
    fn zcode_installation(&self, _: &AgentContext) -> AgentResult<Option<String>> {
        refuse()
    }
    fn harness_mode(&self, _: &AgentContext, _: &str, _: &str, _: &str, _: &str, _: &AtomicBool, _: Instant) -> AgentResult<Option<Value>> {
        refuse()
    }
}
impl CommandFacts for D {
    fn bind(&self, _: &AgentContext, _: &CommandRequest, _: &AtomicBool, _: Instant) -> AgentResult<(CommandAdapter, Arc<dyn CommandLease>)> {
        refuse()
    }
}
impl CompanionFacts for D {
    fn enabled(&self, _: &AgentContext) -> AgentResult<bool> {
        Ok(true)
    }
    fn conversations(&self, _: &AgentContext, _: &str) -> AgentResult<Vec<Value>> {
        Ok(vec![])
    }
    fn message_version(&self, _: &AgentContext, _: &str) -> AgentResult<String> {
        Ok("v0".into())
    }
    fn messages_versioned(&self, _: &AgentContext, _: &str) -> AgentResult<(String, Vec<Value>)> {
        Ok(("v0".into(), vec![]))
    }
}
impl PredictionNativeOwner for D {
    fn preference(&self, _: &AgentContext) -> AgentResult<Option<bool>> {
        Ok(None)
    }
    fn installed_tags(&self, _: &AgentContext) -> AgentResult<Vec<String>> {
        Ok(vec![])
    }
    fn engine(&self, _: &AgentContext) -> AgentResult<Option<Arc<dyn ReadyPredictionEngine>>> {
        Ok(None)
    }
}
impl workspace_ports::ConversationOwner for D {
    fn canonical_id(&self, _: &ProjectsContext, _: &Value, id: &str, _: bool) -> ProjectsResult<String> {
        Ok(id.trim().into())
    }
    fn assert_not_purged(&self, _: &ProjectsContext, _: &Value, _: &str) -> ProjectsResult<()> {
        Ok(())
    }
}
impl codevalanche_ai_connections::qualification::CliActivity for D {
    fn in_use(&self, _: &codevalanche_ai_connections::Context, _: &str) -> Result<bool, String> {
        Ok(false)
    }
}

pub(crate) fn complete_owners(root: &Path, journal: &Path) -> RunRuntimeOwners {
    let d = Arc::new(D { root: root.into() });
    let receipts_root = root.to_path_buf();
    RunRuntimeOwners {
        journal: Some(JournalConfig {
            root_dir: journal.into(),
            owner_id: "fixture-native-owner".into(),
            external_key: None,
            created_at: "2026-10-29T10:00:00.000Z".into(),
        }),
        ai: Some(d.clone()),
        host: Some(d.clone()),
        conversations: Some(d.clone()),
        queue: Some(d.clone()),
        plans: Some(d.clone()),
        actors: Some(Arc::new(codevalanche_agent_runtime::runtime::NativeActors)),
        receipts: Some(Box::new(move || {
            codevalanche_agent_runtime::runtime::receipts::shared(
                &receipts_root,
                codevalanche_agent_runtime::runtime::receipts::ReceiptKey::new(
                    "fixture-secret-never-production-1234567890".into(),
                )
                .ok()?,
            )
            .ok()
        })),
        effects: Some(d.clone()),
        artifacts: Some(d.clone()),
        quota: Some(Arc::new(QuotaService::new(d.clone()))),
        materials: Some(Arc::new(AcceptedMaterialProducer::new(d.clone()))),
        lifecycle: Some(d.clone()),
        checkpoint: Some(d.clone()),
        run_preparation: Some(d.clone()),
        metadata: Some(Arc::new(MetadataService {
            permissions: Arc::new(PermissionService::new(d.clone())),
            commands: CommandService::new(d.clone()),
            companion: CompanionService::new(d.clone()),
        })),
        prediction: Some(Arc::new(PredictionService { owner: d.clone() })),
        permissions: true,
        workspace: WorkspaceOwners {
            conversations: Some(d.clone()),
            browser: Some(Arc::new(Unbound)),
            computer: Some(Arc::new(Unbound)),
            turns: Some(Arc::new(Unbound)),
        },
        session_jar: None,
    }
}

#[test]
fn the_run_runtime_composes_only_with_every_owner() {
    let fixture = Fixture::new();
    let root = fixture.home.clone();
    assert!(complete_owners(&root, &fixture.profile.join("journal")).missing().is_empty());
    let mut without_queue = complete_owners(&root, &fixture.profile.join("journal-a"));
    without_queue.queue = None;
    assert_eq!(without_queue.missing(), vec!["queue"]);
    assert!(compose_runtime(without_queue).is_none());
    assert!(!fixture.profile.join("journal-a").exists(), "no journal opened without every owner");

    let composed = compose_runtime(complete_owners(&root, &fixture.profile.join("journal")))
        .expect("every owner is live");
    // PROJ's seam is complete from the runtime and its owners.
    let projects = &composed.projects;
    assert!(projects.recovery.is_some() && projects.lifecycle.is_some());
    assert!(projects.checkpoint.is_some() && projects.run_preparation.is_some());
}

#[test]
fn one_request_per_route_family_through_the_composed_runtime() {
    let fixture = Fixture::new();
    let composed = compose_runtime(complete_owners(&fixture.root, &fixture.profile.join("journal")))
        .expect("every owner is live");
    let ingress = fixture.ingress(runtime_tier(&composed));
    // POST /runs is wired with its start owners (FN-4 conversations, the
    // queue binding and the runtime as queue owner).
    let start = runtime_tier(&composed).runs.and_then(|runs| runs.start.clone()).expect("start owners");
    assert!(start.conversations.is_some() && start.queue_binding.is_some() && start.queue_owner.is_some());
    // The prompt-queue wakeup is mounted, so the sidecar is told Node stands down.
    assert!(composed.runs.queue_tick.is_some());
    assert_eq!(
        composed.runs.sidecar_environment().get(codevalanche_agent_runtime::workspace::queue_tick::SIDECAR_READY_ENV).map(String::as_str),
        Some("1")
    );
    // The queued run's routes reach the same runs service in process.
    {
        use codevalanche_agent_runtime::workspace::queue_transport::QueueRouteDispatch;
        let routes = super::queue::InProcessRunRoutes::new(None);
        routes.bind(&composed.runs);
        let ctx = ProjectsContext {
            tenant_id: TENANT.into(),
            owner_id: USER.into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            ..fixture.base()
        };
        let answer = routes.post(&ctx, "/api/codevalanche-desktop/agent/runs/run_absent/input", &json!({}));
        assert!(answer.is_some_and(|answer| answer["ok"] != true), "answered natively, never a success");
    }
    let base = format!("/api/codevalanche/workspaces/{}", fixture.workspace);

    // Runs: history and running work over the composed native store.
    let runs = ok(&ingress, "/api/codevalanche-desktop/agent/runs");
    assert_eq!(runs["ok"], true, "{runs}");
    let running = send(&ingress, "GET", "/api/codevalanche-desktop/agent/running").unwrap();
    assert_eq!(running.status, 200, "{}", running.body);
    // An unknown run is the incumbent's 200 envelope with its error, decoded once.
    let unknown = ok(&ingress, "/api/codevalanche-desktop/agent/runs/bad%20id");
    assert_eq!((unknown["error"].as_str(), unknown["runId"].as_str()), (Some("run_not_found"), Some("bad id")));
    // Metadata: the companion catalogue from FN-1's registry.
    let companion = ok(&ingress, "/api/codevalanche-desktop/agent/companion");
    assert!(companion.to_string().contains(&fixture.workspace), "{companion}");
    // Attachments and prediction.
    assert_eq!(ok(&ingress, "/api/codevalanche-desktop/agent/chat-attachments")["ok"], true);
    let prediction = ok(&ingress, "/api/codevalanche-desktop/composer-prediction");
    assert!(prediction.is_object(), "{prediction}");
    // Next's implicit HEAD (GET without a body) and OPTIONS (204 + allow).
    let head = send(&ingress, "HEAD", "/api/codevalanche-desktop/composer-prediction").unwrap();
    assert_eq!((head.status, head.body.is_null()), (200, true));
    let options = send(&ingress, "OPTIONS", "/api/codevalanche-desktop/composer-prediction").unwrap();
    assert_eq!((options.status, options.headers.iter().find(|(k, _)| k == "allow").map(|(_, v)| v.as_str())), (204, Some("GET, HEAD, OPTIONS, POST")));
    // Workspace: an owner-backed tail answered by the runtime itself.
    let turn = ok(&ingress, &format!("{base}/conversations/default/harness-turn"));
    assert_eq!(turn["ok"], true, "{turn}");
    assert_eq!(turn["kept"], false);
    assert_eq!(ok(&ingress, &format!("{base}/agent-tools/manifest"))["ok"], true);

    // FN-4's project quiescence seam reaches the runtime once it is installed.
    let scope = ProjectLifecycleScope {
        workspace_id: fixture.workspace.clone(),
        metadata_root: fixture.storage.clone(),
        code_roots: vec![fixture.root.clone()],
        conversation_ids: vec![],
    };
    let ctx = ProjectsContext { tenant_id: TENANT.into(), owner_id: USER.into(), ..fixture.base() };
    use super::super::owners::RuntimeQuiescence;
    let before = LateQuiescence.reserve(&ctx, &scope);
    assert_eq!(before.err().map(|e| e.code), Some("native_owner_unavailable".to_owned()));
    *RUNTIME.write().unwrap() = Some(composed.lifecycle.clone());
    let after = LateQuiescence.reserve(&ctx, &scope);
    *RUNTIME.write().unwrap() = None;
    // The synthetic lifecycle host refuses its reservation: the answer is the
    // runtime's, not the unavailable seam's.
    assert_eq!(after.err().map(|e| e.code), Some("fixture_unavailable".to_owned()));
}

#[test]
fn studio_message_contract_refuses_unmarked_and_stale_runs_before_dispatch() {
    use codevalanche_static_pages::{StudioMessageContract, MESSAGE_CONTRACT_HEADER};

    let fixture = Fixture::new();
    let composed = compose_runtime(complete_owners(&fixture.root, &fixture.profile.join("journal")))
        .expect("every owner is live");
    let refusal = "This Studio window's version is incompatible with the engine. Restart Codevalanche.";
    let ingress = fixture.ingress(runtime_tier(&composed)).with_message_contract(
        StudioMessageContract::new(1, "engine-a", refusal),
    );
    let runs = "/api/codevalanche-desktop/agent/runs";
    let stream = "/api/creator-desktop/agent/runs/run_absent/run/stream";
    let body = serde_json::to_vec(&json!({
        "id": "req_fixture",
        "admissionKey": "fixture",
        "acceptedPrompt": "Synthetic message",
        "workspace": {"id": fixture.workspace, "rootRef": format!("local:{}", fixture.root.display())},
    })).unwrap();
    let ctx = codevalanche_conversations::Context::new(ProjectsContext {
        tenant_id: TENANT.into(),
        owner_id: USER.into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: Some(Arc::new(LocalDevWorkspaceAuthorization)),
        ..fixture.base()
    });
    let conversations = || codevalanche_conversations::conversations::list(&ctx, &fixture.workspace, "include").unwrap();
    let before = conversations();

    for (method, path) in [
        ("POST", runs),
        ("POST", stream),
        ("POST", "/api/codevalanche-desktop/agent/admissions/receipt"),
        ("GET", "/api/codevalanche-desktop/agent/runs/run_absent/events/stream"),
    ] {
        for marker in [None, Some("1.engine-previous"), Some("2.engine-a")] {
            let headers: Vec<_> = marker.into_iter().map(|value| (MESSAGE_CONTRACT_HEADER, value)).collect();
            let body = if path == runs { body.as_slice() } else { b"{}" };
            let failure = send_body_as(&ingress, method, path, i64::MAX, &headers, body).unwrap();
            assert_eq!(failure.status, 409, "{method} {path}");
            assert_eq!(failure.body, json!({"ok":false,"error":refusal}));
            assert!(!failure.stream_opened, "{method} {path}");
        }
    }

    assert_eq!(conversations(), before);
    let negotiated = [(MESSAGE_CONTRACT_HEADER, "1.engine-a")];
    let history = send_as(&ingress, "GET", runs, i64::MAX, &negotiated).unwrap();
    assert_eq!(history.status, 200);
    assert_eq!(history.body["runs"], json!([]));
    let missing_run = send_body_as(&ingress, "POST", stream, i64::MAX, &negotiated, b"{}").unwrap();
    assert_eq!(missing_run.status, 200);
    assert!(missing_run.stream_opened, "the stream dispatcher received this request");

    let reached = send_body_as(&ingress, "POST", runs, i64::MAX, &negotiated, &body).unwrap();
    assert_ne!(reached.body["error"], refusal);
    assert_eq!(conversations().len(), before.len() + 1, "only the compatible request reached conversation creation");

    // An old window on the same account still carries no negotiation.
    assert_eq!(send_body_as(&ingress, "POST", runs, i64::MAX, &[], &body).unwrap().status, 409);
    assert_eq!(conversations().len(), before.len() + 1);
}

#[test]
fn the_registry_tier_owns_exactly_its_eight_routes() {
    let services = registry_tier();
    let mut answered = Vec::new();
    for route in codevalanche_agent_runtime::http::routes::ROUTES {
        let path = route
            .path
            .replace("[workspaceId]", "ws")
            .replace("[runId]", "run")
            .replace("[conversationId]", "c");
        let matched = codevalanche_agent_runtime::http::routes::route_for(&path).expect("own table");
        if services.answers(&path, matched.definition.path) {
            answered.push(route.path);
        }
    }
    // agent-tools (+ history, manifest), coordination, undo, review decisions,
    // the phone attachment route and the phone companion catalog.
    assert_eq!(answered.len(), 8, "{answered:?}");
}

#[test]
fn the_companion_catalog_reads_fn4_conversations_without_the_run_runtime() {
    let fixture = Fixture::new();
    let mut ctx = fixture.base();
    ctx.tenant_id = TENANT.into();
    ctx.owner_id = USER.into();
    ctx.now = "2026-10-29T10:00:00.000Z".into();
    let store = codevalanche_conversations::Context::new(ctx);
    let created = codevalanche_conversations::conversations::create(
        &store,
        &fixture.workspace,
        &json!({"title":"Phone thread"}),
    )
    .unwrap();
    let conversation = created["id"].as_str().unwrap().to_owned();
    let ingress = fixture.ingress(registry_tier());
    let path = "/api/codevalanche-desktop/agent/companion";

    let empty = ok(&ingress, path);
    let row = |catalog: &Value| {
        catalog["conversations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == conversation.as_str())
            .cloned()
            .unwrap_or_else(|| panic!("{catalog}"))
    };
    assert!(empty.to_string().contains(&fixture.workspace), "{empty}");
    assert_eq!(row(&empty)["title"], "Phone thread");
    // Several PCs: the placement view is the workspaces alone, no conversation.
    let placement = ok(&ingress, &format!("{path}?view=placement"));
    assert_eq!(placement["view"], "placement", "{placement}");
    assert!(placement.get("conversations").is_none() && placement.to_string().contains(&fixture.workspace), "{placement}");
    assert!(!placement.to_string().contains("Phone thread"), "{placement}");
    assert_eq!(row(&empty)["messages"], json!([]));

    // A message written through FN-4 moves the version and reaches the
    // catalog on the next read.
    codevalanche_conversations::messages::append_raw(
        &store,
        &fixture.workspace,
        &conversation,
        &json!([{
            "id": "msg_fixture_1",
            "conversationId": conversation,
            "role": "user",
            "title": "Fixture prompt",
            "body": "Hello from the fixture",
            "createdAt": "2026-10-29T10:00:01.000Z",
        }])
        .to_string(),
        codevalanche_conversations::messages::AppendAuthority::Client,
    )
    .unwrap();
    let filled = ok(&ingress, path);
    let messages = row(&filled)["messages"].clone();
    assert_eq!(messages.as_array().map(Vec::len), Some(1), "{filled}");
    assert_eq!(messages[0]["body"], "Hello from the fixture");

    // The route is GET only; every other method relays, and a lapsed
    // session is refused.
    assert!(send(&ingress, "POST", path).is_err());
    assert!(send(&ingress, "HEAD", path).is_err());
    assert_eq!(send_as(&ingress, "GET", path, 1, &[]).unwrap().status, 403);

    // The owner's off choice is the shell's flag, read per request.
    std::fs::write(
        fixture.profile.join("feature-flags.json"),
        br#"{"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":false}}"#,
    )
    .unwrap();
    let off = send(&ingress, "GET", path).unwrap();
    assert_eq!(off.status, 403);
    assert_eq!(off.body, json!({"ok":false,"error":"feature_disabled","feature":"phoneCompanion"}));
}

#[test]
fn the_run_runtime_composes_with_the_production_host_and_artifacts() {
    let fixture = Fixture::new();
    let production = |owners: &mut RunRuntimeOwners| {
        owners.host = Some(super::super::agents_owners_host::late_run_host());
        owners.artifacts = Some(Arc::new(super::super::agents_owners_artifacts::NativeTurnArtifacts));
    };
    let mut without_host = complete_owners(&fixture.root, &fixture.profile.join("journal-h"));
    production(&mut without_host);
    without_host.host = None;
    assert_eq!(without_host.missing(), vec!["host"]);
    assert!(compose_runtime(without_host).is_none());
    let mut without_artifacts = complete_owners(&fixture.root, &fixture.profile.join("journal-a"));
    production(&mut without_artifacts);
    without_artifacts.artifacts = None;
    assert_eq!(without_artifacts.missing(), vec!["artifacts"]);
    assert!(compose_runtime(without_artifacts).is_none());
    assert!(!fixture.profile.join("journal-h").exists() && !fixture.profile.join("journal-a").exists());
    let mut owners = complete_owners(&fixture.root, &fixture.profile.join("journal"));
    production(&mut owners);
    assert!(compose_runtime(owners).is_some(), "composes with the production host and artifacts");
}

/// Every production owner merged so far (ai, quota, plans, effects, host,
/// artifacts, plus the live journal-side ones) composes together; only the
/// slots other lots still own (lifecycle, workspace, ...) are doubles.
#[test]
fn the_run_runtime_composes_with_every_production_owner_merged_so_far() {
    let fixture = Fixture::new();
    let root = fixture.home.clone();
    let home = BTreeMap::from([("HOME".to_owned(), root.join("home").to_string_lossy().into_owned())]);
    let (owner, context) = super::super::agents_owners_ai::tests::synthetic(&root.join("fn2-profile"), home.clone());
    let mut owners = complete_owners(&fixture.root, &fixture.profile.join("journal"));
    owners.ai = Some(super::super::agents_owners_ai::port(owner.clone(), context.clone()).expect("FN-2 port") as Arc<dyn NativeAiPort>);
    owners.quota = Some(Arc::new(QuotaService::new(Arc::new(
        codevalanche_agent_runtime::runtime::quota_owner::NativeQuotaOwner {
            user_data: Some(root.join("fn2-profile")),
            facts: Arc::new(codevalanche_agent_runtime::runtime::quota_owner::Fn2ReadinessFacts { owner, context }),
        },
    ))));
    owners.plans = Some(super::super::agents_owners_plans::plans(&home));
    owners.effects = Some(Arc::new(super::super::agents_owners_plans::ShellEffects::default()));
    owners.host = Some(super::super::agents_owners_host::late_run_host());
    owners.artifacts = Some(Arc::new(super::super::agents_owners_artifacts::NativeTurnArtifacts));
    assert!(owners.missing().is_empty());
    assert!(compose_runtime(owners).is_some(), "composes with every production owner merged so far");
}
#[path = "agents_owners_ai_quota_compose_tests.rs"]
mod own_ai_quota;
#[path = "agents_owners_workspace_compose_tests.rs"]
mod own_workspace;
