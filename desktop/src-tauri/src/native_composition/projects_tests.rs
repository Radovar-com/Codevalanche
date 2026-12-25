//! The composed Projects host: built only with every live owner, refused when
//! any is missing, and one positive request per route family through the real
//! adapter. FN-3's services are FN-3-shaped doubles (FN-3 is not merged);
//! FN-6 is mounted through its production `ingress::mount` with a synthetic
//! context provider standing in for WEB's (the context's collaborators are
//! FN-6's, not Projects').
use super::*;
use crate::native_route_extensions::projects::ProjectsIngress;
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest},
    session::{AdmittedSession, SessionSource},
};
use codevalanche_projects::recovery::{InventoryScope, RecoveryStopReceipt, RunStopOutcome, StopInventory};
use codevalanche_projects::registry::{ProjectLifecycleScope, ProjectQuiescence};
use codevalanche_workspace_web::ingress::{AdmittedIdentity, ContextProvider, ResolvedContext};
use codevalanche_workspace_web_core as web;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};

const TENANT: &str = "local-dev";
const USER: &str = "local-user";

#[derive(Default)]
struct Fn3 {
    calls: Mutex<Vec<String>>,
    recorded: std::sync::Condvar,
}
impl Fn3 {
    fn record(&self, call: &str) {
        self.calls.lock().unwrap().push(call.into());
        self.recorded.notify_all();
    }
    fn called(&self, call: &str) -> bool {
        self.calls.lock().unwrap().iter().any(|c| c == call)
    }
    /// For a call that another thread makes: returns as soon as it is recorded.
    fn called_from_another_thread(&self, call: &str) -> bool {
        let calls = self.calls.lock().unwrap();
        let limit = std::time::Duration::from_secs(60);
        let (_calls, ended) = self.recorded.wait_timeout_while(calls, limit, |calls| !calls.iter().any(|c| c == call)).unwrap();
        !ended.timed_out()
    }
}
impl RecoveryHost for Fn3 {
    fn replay_run(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<Option<Value>> {
        self.record("replay_run");
        Ok(None)
    }
    fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
        self.record("liveness");
        Ok("unknown".into())
    }
    fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
        self.record("changed_files");
        Ok(json!({"state":"unavailable","reason":"workspace_root_unknown"}))
    }
    fn continue_run(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<Value> {
        self.record("continue_run");
        Err(ProjectsError::new(409, "resume_refused", "resume_refused"))
    }
    fn stop_inventory(&self, _: &ProjectsContext, _: Option<&str>) -> StopInventory {
        self.record("stop_inventory");
        StopInventory { scope: Some(InventoryScope::WorkerAndDescendants), unavailable_reason: None }
    }
    fn stop_run(&self, ctx: &ProjectsContext, run: &str) -> ProjectsResult<RecoveryStopReceipt> {
        self.record("stop_run");
        Ok(RecoveryStopReceipt {
            outcome: RunStopOutcome::Stopped { escalated_to_kill: false },
            inventory: self.stop_inventory(ctx, Some(run)),
        })
    }
}
struct Reservation;
impl ProjectQuiescence for Reservation {
    fn check_current(&self) -> ProjectsResult<()> {
        Ok(())
    }
}
impl ProjectLifecycleService for Fn3 {
    fn quiesce_project(&self, _: &ProjectsContext, _: &ProjectLifecycleScope) -> ProjectsResult<Box<dyn ProjectQuiescence>> {
        self.record("quiesce_project");
        Ok(Box::new(Reservation))
    }
}
impl CheckpointRuntimeOwner for Fn3 {
    fn checkpoint_runtime_sources(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<CheckpointRuntimeSources> {
        self.record("checkpoint_runtime_sources");
        let none = json!({"state":"not-collected","note":"No validated events were observed.","artifacts":[]});
        Ok(CheckpointRuntimeSources {
            tool_approval: none.clone(),
            usage_budget: none.clone(),
            runtime_generation: none.clone(),
            mcp_operations: none,
        })
    }
}
impl RunPreparationOwner for Fn3 {
    fn prepare_projects(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<()> {
        self.record("prepare_projects");
        Ok(())
    }
}
fn fn3_owners(fn3: &Arc<Fn3>) -> AgentRuntimeOwners {
    AgentRuntimeOwners {
        recovery: Some(fn3.clone()),
        lifecycle: Some(fn3.clone()),
        checkpoint: Some(fn3.clone()),
        run_preparation: Some(fn3.clone()),
    }
}

// FN-6's context collaborators, as WEB's provider would supply them.
struct Guard;
impl web::RootGuard for Guard {
    fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> web::WebResult<()> {
        codevalanche_projects::fs::assert_physical_directory(root)
    }
}
struct NoNode;
impl web::NodeRuntimeProvider for NoNode {
    fn resolve(&self, _: web::NodePurpose, _: &AtomicBool) -> web::WebResult<web::NodeRuntime> {
        Err(ProjectsError::new(409, "node_runtime_missing", "No Node in this test."))
    }
}
#[derive(Default)]
struct Generation(AtomicBool);
impl web::TextGeneration for Generation {
    fn generate(
        &self,
        _: &ProjectsContext,
        _: web::GenerationKind,
        model: &str,
        _: &str,
        _: &str,
        _: &AtomicBool,
    ) -> web::WebResult<web::GeneratedText> {
        self.0.store(true, Ordering::SeqCst);
        Ok(web::GeneratedText { text: "Add the greeting".into(), model_id: model.into() })
    }
}
struct WebHost;
impl web::NativeWebHost for WebHost {
    fn workspace_authorization(&self) -> Arc<dyn WorkspaceAuthorization> {
        Arc::new(owners::LocalDevWorkspaceAuthorization)
    }
    fn admit(&self, _: &web::Context, _: &web::Request, _: &web::RouteDefinition, _: &web::Params) -> web::WebResult<TrustedRequestFacts> {
        Ok(TrustedRequestFacts { request_id: "fn6".into(), auth_provider: "local-dev".into(), entitlement_source: "local-dev".into() })
    }
    fn admit_background(&self, _: &web::Context, _: &str, _: &str) -> web::WebResult<TrustedRequestFacts> {
        Err(ProjectsError::new(403, "background_disabled", "No background work in this test."))
    }
}
struct Provider(web::Context);
impl ContextProvider for Provider {
    fn resolve(&self, identity: &AdmittedIdentity) -> Result<ResolvedContext, &'static str> {
        let mut context = self.0.clone();
        context.projects.tenant_id = identity.tenant_id.clone();
        context.projects.owner_id = identity.user_id.clone();
        Ok(ResolvedContext { context, host: Arc::new(WebHost) })
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    profile: PathBuf,
    storage: PathBuf,
    home: PathBuf,
    env: BTreeMap<String, String>,
    fn3: Arc<Fn3>,
    generation: Arc<Generation>,
    _mount: codevalanche_workspace_web::ingress::Mount,
}
fn git() -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|dir| dir.join(if cfg!(windows) { "git.exe" } else { "git" }))
        .find(|candidate| candidate.is_file())
        .expect("git on PATH")
}
impl Fixture {
    fn new() -> Self {
        let base = std::env::var_os("FN1_TEST_ROOT").map(PathBuf::from).unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.fn1-tools/test-profiles")
        });
        std::fs::create_dir_all(&base).unwrap();
        // The shell's own spelling (USERPROFILE, the profile): never `\\?\`.
        let temp = tempfile::tempdir_in(dunce::canonicalize(&base).unwrap()).unwrap();
        let profile = temp.path().join("profile");
        let storage = temp.path().join("workspaces");
        let home = temp.path().join("home");
        for dir in [&profile, &storage, &home] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let env = BTreeMap::from([
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
            ("CODEVALANCHE_WORKSPACE_ROOT".into(), storage.to_string_lossy().into_owned()),
            (if cfg!(windows) { "USERPROFILE" } else { "HOME" }.into(), home.to_string_lossy().into_owned()),
            ("NODE_ENV".into(), "production".into()),
            ("CODEVALANCHE_IDENTITY_ADAPTER".into(), "desktop-cookie".into()),
            ("CODEVALANCHE_DESKTOP_RUST_PROJECTS".into(), "1".into()),
            (codevalanche_workspace_web::ingress::ROUTES_FLAG.into(), "1".into()),
        ]);
        let generation = Arc::new(Generation::default());
        let context = web::Context {
            projects: ProjectsContext {
                storage_root: storage.clone(),
                profile_dir: profile.clone(),
                home_dir: home.clone(),
                tenant_id: TENANT.into(),
                owner_id: USER.into(),
                now: "2026-10-29T10:00:00.000Z".into(),
                authorization: None,
            },
            processes: Arc::new(web::NativeProcessService),
            nodes: Arc::new(NoNode),
            github: None,
            git_executable: git(),
            secrets: None,
            environment: env.clone(),
            locale: "en".into(),
            desktop_launch_token: String::new(),
            github_import_root: None,
            root_guard: Arc::new(Guard),
            clock: Arc::new(web::SystemClock),
            generation: generation.clone(),
            default_model_id: Some("fixture-model".into()),
        };
        let mount = codevalanche_workspace_web::ingress::mount(
            &profile,
            Arc::new(codevalanche_workspace_web::WebServices::new()),
            Arc::new(Provider(context)),
        )
        .unwrap();
        Self { _temp: temp, profile, storage, home, env, fn3: Arc::new(Fn3::default()), generation, _mount: mount }
    }
    fn env(&self) -> HashMap<&str, &str> {
        self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect()
    }
    fn inputs(&self) -> ProjectsOwnerInputs {
        ProjectsOwnerInputs {
            web: mounted_web(&self.env()),
            settings_evidence: Arc::new(NoRuntimeEvidence),
            runtime: fn3_owners(&self.fn3),
        }
    }
    fn ingress(&self) -> ProjectsIngress {
        let host = compose(&self.env(), &self.inputs()).expect("every owner is live");
        ProjectsIngress::new(
            ProjectsContext {
                storage_root: self.storage.clone(),
                profile_dir: self.profile.clone(),
                home_dir: self.home.clone(),
                tenant_id: String::new(),
                owner_id: String::new(),
                now: String::new(),
                authorization: None,
            },
            Arc::new(host),
        )
    }
}

struct Answer {
    status: u16,
    body: Value,
}
fn send(ingress: &ProjectsIngress, method: &str, target: &str, body: Value) -> Result<Answer, &'static str> {
    let session = AdmittedSession {
        tenant_id: TENANT.into(),
        user_id: USER.into(),
        provider: "local-dev".into(),
        source: SessionSource::LocalDev,
        jti: "fixture-jti".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    };
    let method = ::http::Method::from_bytes(method.as_bytes()).unwrap();
    let uri: ::http::Uri = target.parse().unwrap();
    let mut headers = ::http::HeaderMap::new();
    headers.insert("content-type", "application/json".parse().unwrap());
    let raw = if body.is_null() { vec![] } else { serde_json::to_vec(&body).unwrap() };
    let request = ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "", session: &session, body: &raw };
    let answer = ingress.serve(&request)?;
    Ok(Answer {
        status: answer.status,
        body: if answer.body.is_empty() { Value::Null } else { serde_json::from_slice(&answer.body).unwrap() },
    })
}
fn ok(ingress: &ProjectsIngress, method: &str, target: &str, body: Value, status: u16) -> Value {
    let answer = send(ingress, method, target, body).unwrap_or_else(|reason| panic!("{method} {target} relayed: {reason}"));
    assert_eq!(answer.status, status, "{method} {target}: {}", answer.body);
    answer.body
}
fn create_workspace(ingress: &ProjectsIngress, body: Value) -> Value {
    ok(ingress, "POST", "/api/codevalanche/workspaces", body, 201)
}
fn browse_folders(ingress: &ProjectsIngress) -> Value {
    ok(ingress, "GET", "/api/codevalanche-desktop/folders", Value::Null, 200)
}

#[test]
fn row_builds_only_with_every_live_owner() {
    let fixture = Fixture::new();
    let env = fixture.env();
    assert!(compose(&env, &fixture.inputs()).is_some());
    // Each missing owner refuses the whole host: no partial host, Node answers.
    let mut missing = vec![];
    for slot in 0..4 {
        let mut inputs = fixture.inputs();
        match slot {
            0 => inputs.runtime.recovery = None,
            1 => inputs.runtime.lifecycle = None,
            2 => inputs.runtime.checkpoint = None,
            _ => inputs.runtime.run_preparation = None,
        }
        missing.push(inputs);
    }
    let mut without_web = fixture.inputs();
    without_web.web = None;
    missing.push(without_web);
    for inputs in &missing {
        assert!(compose(&env, inputs).is_none());
    }
    for key in ["CODEVALANCHE_DESKTOP_USER_DATA_DIR", "CODEVALANCHE_WORKSPACE_ROOT"] {
        let mut partial = env.clone();
        partial.remove(key);
        assert!(compose(&partial, &fixture.inputs()).is_none(), "{key}");
    }
    // FN-6's row off, or its owner not mounted for this profile: no web owner.
    let mut off = env.clone();
    off.insert(codevalanche_workspace_web::ingress::ROUTES_FLAG, "0");
    assert!(mounted_web(&off).is_none());
    let other = fixture.home.join("unmounted-profile");
    std::fs::create_dir_all(&other).unwrap();
    let other = other.to_string_lossy().into_owned();
    let mut unmounted = env.clone();
    unmounted.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &other);
    assert!(mounted_web(&unmounted).is_none());
    assert!(mounted_web(&env).is_some());
}

#[test]
fn production_factory_returns_none_until_fn3_supplies_its_owners() {
    // Nothing in the app supplies FN-3's owners yet, so today's behaviour is
    // kept: the factory refuses and `projects::build` registers no row.
    let fixture = Fixture::new();
    assert!(factory(&fixture.env()).is_none());
}

#[test]
fn abandoned_workspace_reads_stop_before_the_admitted_file_handlers() {
    use crate::proxy::http_ingress::client_gone::{serving, Watch};
    let fixture = Fixture::new();
    let ingress = fixture.ingress();
    let project = |name: &str| {
        let root = fixture.home.join("projects").join(name);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("read.txt"), name).unwrap();
        let made = create_workspace(&ingress, json!({"name":name,"rootDir":root}));
        format!("/api/codevalanche/workspaces/{}", made["workspace"]["id"].as_str().unwrap())
    };
    let old = project("Earlier");
    let new = project("Current");
    let watch = Watch::new();
    let flag = watch.flag();
    drop(watch);
    for (method, tail) in [
        ("GET", "files?path=read.txt"),
        ("HEAD", "files/status?path=read.txt"),
        ("GET", "files"),
        ("GET", "search-replace?query=Earlier"),
        ("GET", "studio-files"),
        ("GET", "compare?snapshotId=unavailable"),
        ("GET", "git?view=changes"),
    ] {
        let stale = serving(flag.clone(), || {
            send(&ingress, method, &format!("{old}/{tail}"), Value::Null).unwrap()
        });
        assert_eq!(stale.status, 499, "{tail}");
        assert!(stale.body.is_null(), "no payload to serialize for {tail}");
    }
    let current = ok(&ingress, "GET", &format!("{new}/files?path=read.txt"), Value::Null, 200);
    assert_eq!(current["content"], "Current");
    let again = ok(&ingress, "GET", &format!("{old}/files?path=read.txt"), Value::Null, 200);
    assert_eq!(again["content"], "Earlier");
}

#[test]
fn one_positive_request_per_route_family_through_the_composed_host() {
    let fixture = Fixture::new();
    let ingress = fixture.ingress();

    let readiness = ok(&ingress, "GET", "/api/readiness", Value::Null, 200);
    assert_eq!(readiness["ok"], true, "{readiness}");
    let folders = browse_folders(&ingress);
    assert_eq!(folders["ok"], true);
    let onboarding = ok(&ingress, "GET", "/api/codevalanche-desktop/onboarding", Value::Null, 200);
    assert_eq!(onboarding["starterModelLabel"], "Qwen3.8 27B", "{onboarding}");
    assert_eq!(onboarding["starterModelMemoryKind"], "recommended");

    // Creation through FN-7's Settings domain: the first-run document is
    // created by the Settings owner and records the parent folder.
    let adopted = fixture.home.join("projects").join("greeting");
    std::fs::create_dir_all(&adopted).unwrap();
    let made = create_workspace(&ingress, json!({"name":"Greeting","rootDir":adopted}));
    let id = made["workspace"]["id"].as_str().unwrap().to_owned();
    let settings: Value =
        serde_json::from_slice(&std::fs::read(fixture.profile.join("settings.json")).unwrap()).unwrap();
    assert_eq!(
        settings["projects"]["lastAddProjectDirectory"],
        adopted.parent().unwrap().to_string_lossy().as_ref()
    );
    assert!(fixture.fn3.called("prepare_projects"));
    let base = format!("/api/codevalanche/workspaces/{id}");
    let listed = ok(&ingress, "GET", "/api/codevalanche/workspaces", Value::Null, 200);
    assert!(listed.to_string().contains(&id));
    ok(&ingress, "GET", &base, Value::Null, 200);
    ok(&ingress, "PATCH", &base, json!({"name":"Greeting app"}), 200);

    // Files, compare, search, Studio.
    ok(
        &ingress,
        "PUT",
        &format!("{base}/files"),
        json!({"path":"hello.txt","content":"Hello\n","expectedPreviousContentSha256":"absent"}),
        200,
    );
    let read = ok(&ingress, "GET", &format!("{base}/files?path=hello.txt"), Value::Null, 200);
    assert_eq!(read["content"], "Hello\n");
    ok(&ingress, "GET", &format!("{base}/files/status?path=hello.txt"), Value::Null, 200);
    ok(&ingress, "GET", &format!("{base}/search-replace?query=Hello"), Value::Null, 200);
    ok(&ingress, "GET", &format!("{base}/studio-files"), Value::Null, 200);
    ok(&ingress, "GET", &format!("{base}/studio-ui-state"), Value::Null, 200);
    // Studio panels read FN-6's live preview session.
    let panels = ok(&ingress, "GET", &format!("{base}/studio-panels"), Value::Null, 200);
    assert_eq!(panels["ok"], true, "{panels}");

    // Snapshots: the checkpoint bundle takes FN-3's runtime sources.
    ok(&ingress, "POST", &format!("{base}/snapshots"), json!({"action":"capture-checkpoint-bundle"}), 201);
    assert!(fixture.fn3.called("checkpoint_runtime_sources"));

    // Local Git is FN-1's; the pull request read and the commit message are
    // FN-6's (the latter through FN-6's FN-2 generation port).
    ok(&ingress, "POST", &format!("{base}/git"), json!({"surface":"activity_git","action":"init"}), 200);
    ok(&ingress, "GET", &format!("{base}/git?view=changes"), Value::Null, 200);
    let snapshots = ok(&ingress, "GET", &format!("{base}/snapshots"), Value::Null, 200);
    let snapshot = snapshots["snapshotIndex"]["snapshots"][0]["id"].as_str().unwrap();
    ok(&ingress, "GET", &format!("{base}/compare?snapshotId={snapshot}"), Value::Null, 200);
    let pull = ok(&ingress, "GET", &format!("{base}/git?view=pull-request"), Value::Null, 200);
    assert_eq!(pull["ok"], true, "{pull}");
    std::process::Command::new(git()).args(["add", "hello.txt"]).current_dir(&adopted).status().unwrap();
    let suggestion = ok(&ingress, "POST", &format!("{base}/git"), json!({"action":"suggest-commit-message"}), 200);
    assert_eq!(suggestion["suggestion"]["message"], "Add the greeting", "{suggestion}");
    assert!(fixture.generation.0.load(Ordering::SeqCst));
    // Remote Activity Git is FN-1's too: with no remote configured, a push is
    // refused in words, never relayed.
    let push = ok(&ingress, "POST", &format!("{base}/git"), json!({"surface":"activity_git","action":"push","confirmDefaultBranch":true}), 409);
    assert_eq!(push["result"]["code"], "invalid_remote_name", "{push}");

    // Notifications read FN-4's canonical summaries.
    let conversations = codevalanche_conversations::Context::new(ProjectsContext {
        storage_root: fixture.storage.clone(),
        profile_dir: fixture.profile.clone(),
        home_dir: fixture.home.clone(),
        tenant_id: TENANT.into(),
        owner_id: USER.into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: Some(Arc::new(owners::LocalDevWorkspaceAuthorization)),
    });
    let conversation = codevalanche_conversations::conversations::create(&conversations, &id, &json!({"title":"Say hello"})).unwrap();
    let cid = conversation["id"].as_str().unwrap();
    let manifest = conversations.projects.manifest(&id).unwrap();
    let creator = conversations.projects.metadata_root(&manifest).unwrap().join(".creator");
    // A finished run left unread activity on the summary (written as the
    // runtime's message commit would leave it).
    let index = creator.join("conversations.json");
    let mut summaries: Value = serde_json::from_slice(&std::fs::read(&index).unwrap()).unwrap();
    summaries["conversations"][0]["lastActivityId"] = json!("activity-1");
    summaries["conversations"][0]["lastRunId"] = json!("run-1");
    std::fs::write(&index, serde_json::to_vec(&summaries).unwrap()).unwrap();
    ok(&ingress, "GET", "/api/codevalanche/activity-inbox", Value::Null, 200);
    let unread = ok(&ingress, "GET", "/api/codevalanche/unread-notifications", Value::Null, 200);
    assert_eq!(unread["unreadCount"], 1, "{unread}");
    assert_eq!(unread["items"][0]["conversationId"], cid);
    // A conversation present in FN-4's deletion ledger is "not found" at the
    // door, and FN-4's reader no longer lists it.
    let ledger = creator.join("archive-deletions.json");
    std::fs::write(
        &ledger,
        serde_json::to_vec(&json!([{"conversationId":cid,"projectId":id,"deletedAt":"2026-10-29T10:00:00.000Z","runIds":[]}])).unwrap(),
    )
    .unwrap();
    let gone = send(&ingress, "GET", &format!("{base}/files?path=hello.txt&conversationId={cid}"), Value::Null).unwrap();
    assert_eq!((gone.status, gone.body["error"].clone()), (404, json!("Not found.")), "{}", gone.body);
    let unread = ok(&ingress, "GET", "/api/codevalanche/unread-notifications", Value::Null, 200);
    assert_eq!(unread["unreadCount"], 0, "{unread}");
    std::fs::remove_file(&ledger).unwrap();

    // Session recovery reaches FN-3's recovery owner.
    let plan = ok(&ingress, "GET", "/api/codevalanche-desktop/session-recovery", Value::Null, 200);
    assert_eq!(plan["ok"], true, "{plan}");
    assert!(fixture.fn3.called("liveness") && fixture.fn3.called("changed_files"));

    // Deletion answers once the request is kept; the scheduler store is consulted and FN-3 quiesces the project on the deletion's own thread.
    let deleted = ok(&ingress, "DELETE", &base, Value::Null, 200);
    assert_eq!(deleted["result"]["ok"], true, "{deleted}");
    assert!(fixture.fn3.called_from_another_thread("quiesce_project"));
}

#[test]
fn projects_route_and_settings_writer_share_the_explicit_document_for_twenty_races() {
    // These twenty requests consume the full process-wide allowance. Keep
    // the real limit and all races, in a process with its own request history.
    const CHILD: &str = "CV_PROJECT_RACE_CASE";
    let thread = std::thread::current();
    let case = thread.name().unwrap();
    if std::env::var(CHILD).as_deref() != Ok(case) {
        let run = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", case, "--nocapture", "--color", "never"])
            .env(CHILD, case)
            .output()
            .unwrap();
        let log = String::from_utf8_lossy(&run.stdout);
        assert!(
            run.status.success() && log.contains("test result: ok. 1 passed; 0 failed; 0 ignored;"),
            "{log}\n{}",
            String::from_utf8_lossy(&run.stderr)
        );
        return;
    }
    use codevalanche_desktop_domain_api::settings::{LosslessValue, SettingsEnvironment, SettingsStore};
    use std::{fs, sync::Barrier};

    let mut fixture = Fixture::new();
    let selected_dir = fixture.profile.with_file_name("explicit");
    fs::create_dir(&selected_dir).unwrap();
    let selected = selected_dir.join("settings.json");
    let fallback = fixture.profile.join("settings.json");
    let fallback_bytes = br#"{"schemaVersion":"1.0.0","providers":[],"marker":"fallback"}"#;
    fs::write(&fallback, fallback_bytes).unwrap();
    fixture.env.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        selected.to_string_lossy().into_owned(),
    );
    let ingress = fixture.ingress();
    let store = SettingsStore::new(SettingsEnvironment::explicit(&selected));
    let original = r#"{"schemaVersion":"1.0.0","providers":[],"projects":{"future":"\uD800"},"diff":{"ignoreWhitespaceByDefault":false,"future":69}}"#;
    let original_document = LosslessValue::parse(original).unwrap();

    for iteration in 0..20 {
        let parent = fixture.home.join(format!("group-{iteration}"));
        let adopted = parent.join("project");
        fs::create_dir_all(&adopted).unwrap();
        fs::write(&selected, original).unwrap();
        let barrier = Barrier::new(2);
        std::thread::scope(|scope| {
            let projects = scope.spawn(|| {
                barrier.wait();
                create_workspace(
                    &ingress,
                    json!({"name":format!("Fixture {iteration}"),"rootDir":adopted}),
                )
            });
            let settings = scope.spawn(|| {
                barrier.wait();
                store.mutate_lossless(None, &NoRuntimeEvidence, |current| {
                    let mut next = current.clone();
                    next["diff"]["ignoreWhitespaceByDefault"] = Value::Bool(true).into();
                    next
                })
            });
            let added = projects.join().unwrap();
            assert!(added["workspace"]["id"].is_string());
            let saved = settings.join().unwrap().unwrap();
            assert_eq!(saved["ok"], true);
        });

        let stored = LosslessValue::parse(&fs::read_to_string(&selected).unwrap()).unwrap();
        assert_eq!(stored["projects"]["lastAddProjectDirectory"].as_str(), parent.to_str());
        assert_eq!(stored["diff"]["ignoreWhitespaceByDefault"], true);
        assert_eq!(stored["projects"]["future"], original_document["projects"]["future"]);
        assert_eq!(stored["diff"]["future"], original_document["diff"]["future"]);
        assert_eq!(fs::read(&fallback).unwrap(), fallback_bytes.as_slice());
        assert!(!selected_dir.join("settings.json.write.lock").exists());
    }
}

#[test]
fn workspace_git_uses_the_mounted_settings_owner_for_reads_and_checkouts() {
    use codevalanche_projects::git;
    use std::fs;

    let mut fixture = Fixture::new();
    let selected = fixture.profile.with_file_name("git-preferences.json");
    let implicit = fixture.profile.join("settings.json");
    let settings = |prefix| json!({"schemaVersion":"1.0.0","providers":[],"git":{"branchPrefix":prefix}}).to_string();
    let implicit_text = settings("implicit");
    fs::write(&implicit, &implicit_text).unwrap();
    fs::write(&selected, settings("selected")).unwrap();
    fixture.env.insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), selected.to_string_lossy().into_owned());

    let repo = fixture.home.join("git-settings-workspace");
    fs::create_dir(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.invalid"]).unwrap();
    fs::write(repo.join("fixture.txt"), "synthetic input").unwrap();
    git::run(&repo, &["add", "--", "fixture.txt"]).unwrap();
    git::run(&repo, &["commit", "--no-verify", "-m", "Fixture"]).unwrap();

    let ingress = fixture.ingress();
    let workspace = create_workspace(&ingress, json!({"name":"Git Settings fixture","rootDir":repo}));
    let id = workspace["workspace"]["id"].as_str().unwrap();
    let target = format!("/api/codevalanche/workspaces/{id}/git");
    // Project adoption stores the last directory in the same file.
    let selected_text = fs::read_to_string(&selected).unwrap();
    let view = || ok(&ingress, "GET", &format!("{target}?view=settings"), Value::Null, 200);
    assert_eq!(view()["settings"]["effective"]["branchPrefix"], "selected");
    let saved = ok(&ingress, "POST", &target, json!({"surface":"git_settings","patch":{"branchPrefix":"workspace"}}), 200);
    assert_eq!(saved["settings"]["effective"]["branchPrefix"], "workspace");
    assert_eq!(saved["settings"]["app"]["branchPrefix"], "selected");
    ok(&ingress, "POST", &target, json!({"surface":"git_settings","patch":{"branchPrefix":null}}), 200);
    let copy = ok(&ingress, "POST", &target, json!({"action":"worktree-create","branch":"fixture","createBranch":true}), 200);
    let path = PathBuf::from(copy["worktreePath"].as_str().unwrap());
    assert_eq!(git::run(&path, &["symbolic-ref", "--short", "HEAD"]).unwrap().trim(), "selected/fixture");
    assert_eq!(fs::read_to_string(&selected).unwrap(), selected_text);
    assert_eq!(fs::read_to_string(&implicit).unwrap(), implicit_text);

    fs::rename(&selected, selected.with_file_name("missing-for-read.json")).unwrap();
    let refused = send(&ingress, "GET", &format!("{target}?view=settings"), Value::Null).unwrap();
    assert_eq!(refused.status, 409);
}

#[test]
fn folder_picker_reads_the_remembered_directory_from_the_explicit_settings_document() {
    use std::fs;

    let mut fixture = Fixture::new();
    let explicit_dir = fixture.home.join("remembered-explicit");
    let profile_dir = fixture.home.join("remembered-profile");
    for path in [&explicit_dir, &profile_dir] {
        fs::create_dir(path).unwrap();
    }
    let explicit = fixture.profile.with_file_name("settings-owner.json");
    for (document, directory) in [
        (explicit.clone(), &explicit_dir),
        (fixture.profile.join("settings.json"), &profile_dir),
    ] {
        let body = json!({
            "schemaVersion": "1.0.0",
            "providers": [],
            "projects": { "lastAddProjectDirectory": directory },
        });
        fs::write(document, serde_json::to_vec(&body).unwrap()).unwrap();
    }
    fixture.env.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        explicit.to_string_lossy().into_owned(),
    );
    let folders = browse_folders(&fixture.ingress());
    assert_eq!(folders["ok"], true);
    assert_eq!(folders["path"].as_str(), explicit_dir.to_str());
}

/// The scheduler owner retires only authorities whose code folder no remaining
/// registration names, and keeps everything when a registration is unreadable.
#[test]
fn project_deletion_retires_only_unregistered_scheduler_authorities() {
    use codevalanche_desktop_domain_api::automations::{self, delivery as d};
    let fixture = Fixture::new();
    let ingress = fixture.ingress();
    let kept = fixture.home.join("projects").join("kept");
    let deleted = fixture.home.join("projects").join("deleted");
    for dir in [&kept, &deleted] {
        std::fs::create_dir_all(dir).unwrap();
    }
    ok(&ingress, "POST", "/api/codevalanche/workspaces", json!({"name":"Kept","rootDir":kept}), 201);
    let digest = |root: &Path| automations::workspace_digest(&root.to_string_lossy());
    let id_for = |root: &Path| format!("adv1:{}:atm_fixture", digest(root));
    let store = d::AuthorityStore::open(&fixture.profile.join("automation-delivery")).unwrap();
    store
        .transact(|state| {
            let mut authority = d::AutomationDeliveryAuthority::new(state.clone());
            for root in [&kept, &deleted] {
                let projection = d::AuthorityProjectionV1 {
                    authority_id: d::AuthorityIdV1::parse(&id_for(root)).unwrap(),
                    automation_id: "atm_fixture".into(),
                    workspace_root_digest: digest(root),
                    revision: 1,
                    fingerprint: "f".repeat(64),
                    created_at_ms: 0,
                    enabled: true,
                    time_zone: "Europe/Helsinki".into(),
                    schedule: None,
                    misfire_policy: d::MisfirePolicyV1::RunOnce,
                    retry_policy: d::RetryPolicyV1 {
                        strategy: d::RetryStrategyV1::None,
                        max_attempts: 1,
                        base_delay_ms: 1_000,
                        max_delay_ms: 1_000,
                        retry_canceled: false,
                    },
                    cooldown_until_ms: None,
                    definition_fingerprint: "d".repeat(64),
                };
                authority.upsert_authority(projection, d::UpsertModeV1::Disabled, 1)?;
            }
            *state = authority.into_state();
            Ok(())
        })
        .unwrap();
    let owner = owners::SchedulerRetirement {
        profile: fixture.profile.clone(),
        registry_roots: vec![fixture.storage.clone(), fixture.profile.join(".creator-workspaces")],
    };
    let ctx = ProjectsContext {
        storage_root: fixture.storage.clone(),
        profile_dir: fixture.profile.clone(),
        home_dir: fixture.home.clone(),
        tenant_id: TENANT.into(),
        owner_id: USER.into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: Some(Arc::new(owners::LocalDevWorkspaceAuthorization)),
    };
    let held = |ids: &[String]| {
        let state = store.read().unwrap();
        ids.iter().map(|id| state.authorities.contains_key(id.as_str())).collect::<Vec<_>>()
    };
    let both = [id_for(&kept), id_for(&deleted)];
    owner.prepare_project_deletion(&ctx, &[deleted.clone()]).unwrap();

    // A registration whose code folder cannot be read could be the deleted
    // folder: nothing is retired.
    let unreadable = fixture.storage.join(TENANT).join("ws-unreadable");
    std::fs::create_dir_all(&unreadable).unwrap();
    assert_eq!(owner.retire_project_authorities(&ctx, &[deleted.clone()]).unwrap(), Vec::<String>::new());
    assert_eq!(held(&both), [true, true]);
    std::fs::remove_dir_all(&unreadable).unwrap();

    // A folder a registration still names keeps its authority.
    assert_eq!(owner.retire_project_authorities(&ctx, &[kept.clone()]).unwrap(), Vec::<String>::new());
    // The deleted folder's authority is retired; the kept one stays.
    assert_eq!(owner.retire_project_authorities(&ctx, &[deleted.clone()]).unwrap(), vec![id_for(&deleted)]);
    assert_eq!(held(&both), [true, false]);
}

#[test]
fn n10_r11_local_projects_work_without_a_github_session() {
    // Clean Windows, GitHub CLI absent or signed out: FN-6 never mounts. The
    // Projects row still builds, lists, and adds a local folder.
    let fixture = Fixture::new();
    let mut env = fixture.env();
    env.insert(codevalanche_workspace_web::ingress::ROUTES_FLAG, "0");
    assert!(mounted_web(&env).is_none());
    let host = host_with(&env, fn3_owners(&fixture.fn3)).expect("Projects builds without FN-6");
    let ingress = ProjectsIngress::new(
        ProjectsContext {
            storage_root: fixture.storage.clone(),
            profile_dir: fixture.profile.clone(),
            home_dir: fixture.home.clone(),
            tenant_id: String::new(),
            owner_id: String::new(),
            now: String::new(),
            authorization: None,
        },
        host,
    );
    ok(&ingress, "GET", "/api/codevalanche/workspaces", Value::Null, 200);
    let folder = fixture.home.join("projects").join("offline");
    std::fs::create_dir_all(&folder).unwrap();
    let made = ok(&ingress, "POST", "/api/codevalanche/workspaces", json!({"name":"Offline","rootDir":folder}), 201);
    let id = made["workspace"]["id"].as_str().unwrap().to_owned();
    ok(&ingress, "GET", &format!("/api/codevalanche/workspaces/{id}"), Value::Null, 200);
    // The Studio loads its panels (no preview running) ...
    ok(&ingress, "GET", &format!("/api/codevalanche/workspaces/{id}/studio-panels"), Value::Null, 200);
    // ... and only pull request / suggested commit text refuse, plainly.
    let ctx = ProjectsContext {
        storage_root: fixture.storage.clone(), profile_dir: fixture.profile.clone(), home_dir: fixture.home.clone(),
        tenant_id: String::new(), owner_id: String::new(), now: String::new(), authorization: None,
    };
    let refused = owners::WorkspaceWebUnavailable.pull_request(&ctx, &Value::Null, &Default::default());
    assert_eq!(refused.err().map(|e| e.status), Some(503));
}
