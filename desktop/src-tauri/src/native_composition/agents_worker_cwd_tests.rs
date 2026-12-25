//! The real desktop reservation + persisted Missions binding + OS protocol process.
use super::*;
use codevalanche_agent_runtime::{
    actors::{
        self,
        parked::{NativeParkedLedger, ParkedTrace, ProcessLiveness},
    },
    ports::*,
    runtime::{restart_resume::ResumeScope, *},
    RealClock,
};
use codevalanche_missions::{model::{NewAgent, NewProject}, AgentState, Missions, MissionsStore, Ports, Project, RunStart, Observation, MissionsResult};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[allow(dead_code)]
#[path = "../../../native/rust/codevalanche-agent-runtime/tests/support/run_runtime.rs"]
mod runtime_support;

use codevalanche_missions::repo_roots::RepoChoice;

#[path = "agents_worker_launch_branch_tests.rs"]
mod launch_branch;

const OWNED_MARKER: &str = "WORKER existing bytes";
const NEIGHBOR_MARKER: &str = "NEIGHBOR existing bytes";
const PROJECT_MARKER: &str = "MAIN owner bytes";

struct IdlePorts {
    repo: PathBuf,
    checkout: PathBuf,
}
impl Ports for IdlePorts {
    fn now_ms(&self) -> i64 { 1 }
    fn create_conversation(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> { unreachable!() }
    fn create_worktree(&self, _: &Project, _: &str) -> MissionsResult<String> {
        make_worktree(&self.repo, &self.checkout, "worker-owned", OWNED_MARKER);
        Ok(self.checkout.display().to_string())
    }
    fn worktrees_supported(&self, _: &Project) -> bool { true }
    fn start_run(&self, _: &Project, _: &RunStart) -> MissionsResult<String> { unreachable!() }
    fn observe(&self, _: &str) -> Option<Observation> { None }
    fn steer(&self, _: &str, _: &str) -> bool { false }
    fn cancel(&self, _: &str) {}
    fn post(&self, _: &Project, _: &str, _: &str) -> MissionsResult<()> { Ok(()) }
    fn append_memory(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> { unreachable!() }
    fn repo_choice(&self, _: &Project) -> RepoChoice {
        RepoChoice::Repo { root: self.repo.clone(), relative: "app".into(), announce: false }
    }
}
/// What happens to the worker's copy between the model's admission and the start of its process.
type BeforeLaunch = Box<dyn Fn() + Send + Sync>;
struct Provider {
    probe: PathBuf,
    helper: PathBuf,
    calls: Arc<Mutex<Vec<PathBuf>>>,
    override_cwd: Option<PathBuf>,
    before_launch: Option<BeforeLaunch>,
}
struct Model { facts: ModelFacts, cwd: PathBuf, probe: PathBuf }
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts { &self.facts }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let mut environment = BTreeMap::new();
        for key in ["SystemRoot", "WINDIR", "TEMP", "TMP", "PATH"] {
            if let Ok(value) = std::env::var(key) { environment.insert(key.into(), value); }
        }
        environment.insert("FN3_FIXTURE_CWD_PROBE".into(), "1".into());
        environment.insert("FN3_FIXTURE_PENDING_CHUNKS".into(), "0".into());
        Ok(LaunchMaterial { executable:self.probe.clone(), args:vec!["claude".into()], cwd:self.cwd.clone(), environment })
    }
}
impl NativeAiPort for Provider {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> { unreachable!() }
    fn acquire(&self, _: &AgentContext, r: &AcquireModel) -> AgentResult<ModelAdmission> {
        self.calls.lock().unwrap().push(r.workspace.clone());
        Ok(ModelAdmission::Ready(Arc::new(Model { facts:ModelFacts { choice:r.choice.clone(), account:Value::Null, bound_usage:BoundUsage::Unknown, model:Value::Null, connection:Value::Null, credential_generation:"cwd-fixture".into() }, cwd:self.override_cwd.as_ref().unwrap_or(&r.workspace).clone(), probe:self.probe.clone() })))
    }
}
impl ActorPlanOwner for Provider {
    fn prepare(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, _: &NativeToolRequest) -> AgentResult<NativeActorPlan> {
        if let Some(change) = &self.before_launch {
            change();
        }
        Ok(NativeActorPlan::Claude(actors::claude::ClaudeRun { helper:self.helper.clone(), launch_options:json!({"model":"fixture-model","streamInput":true,"permissionMode":"bypassPermissions"}), collector_options:json!({}), initial_input:json!({"type":"user","message":{"role":"user","content":"Read implicit cwd and relative marker"}}), accepts_effort:false, mcp:None, parked:None, plugin:None }))
    }
    fn observe_result(&self, _: &AgentContext, _: &RunScope, _: &NativeToolRequest, _: &dyn ModelReservation, _: &actors::ActorResult) -> AgentResult<()> { Ok(()) }
}

#[test]
fn desktop_cwd_starts_in_the_assigned_subfolder() {
    check_desktop_cwd("desktop_cwd_starts_in_the_assigned_subfolder", Scenario::Existing);
}

#[test]
fn desktop_cwd_refuses_another_workers_folder_at_spawn() {
    check_desktop_cwd("desktop_cwd_refuses_another_workers_folder_at_spawn", Scenario::Foreign);
}

#[test]
fn desktop_cwd_uses_the_subfolder_on_first_direct_turn() {
    check_desktop_cwd("desktop_cwd_uses_the_subfolder_on_first_direct_turn", Scenario::First);
}

#[test]
fn desktop_cwd_refuses_branch_change_after_model_acquisition() {
    check_desktop_cwd("desktop_cwd_refuses_branch_change_after_model_acquisition", Scenario::BranchChanged);
}

#[test]
fn desktop_cwd_keeps_the_writer_after_a_branch_switch_between_turns() {
    check_desktop_cwd("desktop_cwd_keeps_the_writer_after_a_branch_switch_between_turns", Scenario::RetainedBranch);
}

#[test]
fn desktop_cwd_restart_refuses_the_neighbor_at_the_saved_path() {
    check_desktop_cwd("desktop_cwd_restart_refuses_the_neighbor_at_the_saved_path", Scenario::RestartNeighbor);
}

#[test]
fn desktop_cwd_restart_refuses_a_different_branch_in_the_same_copy() {
    check_desktop_cwd("desktop_cwd_restart_refuses_a_different_branch_in_the_same_copy", Scenario::RestartBranch);
}

const PROJECT_RESTART_STAGE: &str = "FN3_SYNTHETIC_PROJECT_RESTART_STAGE";
const PROJECT_RESTART_SEED: &str = "FN3_SYNTHETIC_PROJECT_RESTART_SEED";

#[test]
fn desktop_cwd_m10_ordinary_project_replacement_after_restart_is_refused() {
    check_ordinary_restart("desktop_cwd_m10_ordinary_project_replacement_after_restart_is_refused", Scenario::ProjectRestartSwap);
}

#[test]
fn desktop_cwd_m10_legacy_project_can_restart_at_its_registered_root() {
    check_ordinary_restart("desktop_cwd_m10_legacy_project_can_restart_at_its_registered_root", Scenario::ProjectLegacy);
}

fn check_ordinary_restart(name: &str, scenario: Scenario) {
    match std::env::var(PROJECT_RESTART_STAGE).as_deref() {
        Ok("seed") => check_desktop_cwd(name, scenario),
        Ok("resume") => restart_ordinary_project(scenario),
        _ => {
            let seed_path = tempfile::NamedTempFile::new().unwrap();
            for stage in ["seed", "resume"] {
                let result = std::process::Command::new(std::env::current_exe().unwrap())
                    .arg("--exact").arg(format!("{}::{name}", module_path!().split_once("::").unwrap().1))
                    .arg("--nocapture")
                    .env("CODEVALANCHE_SYNTHETIC_WORKER_CWD_CHILD", "1")
                    .env(PROJECT_RESTART_STAGE, stage).env(PROJECT_RESTART_SEED, seed_path.path())
                    .output().unwrap();
                print!("{}", String::from_utf8_lossy(&result.stdout));
                eprint!("{}", String::from_utf8_lossy(&result.stderr));
                assert!(String::from_utf8_lossy(&result.stdout).contains("running 1 test"));
                assert!(result.status.success(), "ordinary project {stage} failed");
                if stage == "seed" && scenario == Scenario::ProjectRestartSwap {
                    let seed: Value = serde_json::from_reader(std::fs::File::open(seed_path.path()).unwrap()).unwrap();
                    let parent = Path::new(seed["fixture"].as_str().unwrap());
                    let root = Path::new(seed["root"].as_str().unwrap());
                    replace_project(parent, root);
                }
            }
        }
    }
}

#[test]
fn desktop_cwd_m10_detached_worktree_can_restart_after_a_commit() {
    check_desktop_cwd("desktop_cwd_m10_detached_worktree_can_restart_after_a_commit", Scenario::DetachedCommit);
}

#[test]
fn desktop_cwd_m10_detached_restart_refuses_a_different_physical_worktree() {
    check_desktop_cwd("desktop_cwd_m10_detached_restart_refuses_a_different_physical_worktree", Scenario::DetachedNeighbor);
}

#[test]
fn desktop_cwd_m10_legacy_isolated_turn_without_proof_requires_a_new_send() {
    check_desktop_cwd("desktop_cwd_m10_legacy_isolated_turn_without_proof_requires_a_new_send", Scenario::WorkerLegacy);
}

#[test]
#[ignore = "requires a synthetic journal emitted by the pre-F7 desktop test binary"]
fn desktop_cwd_m10_upgrade_resumes_the_legacy_detached_worker() {
    let seed_path = std::env::var_os("FN3_SYNTHETIC_DETACHED_UPGRADE_SEED").expect("run the pre-F7 writer first");
    let seed: Value = serde_json::from_reader(std::fs::File::open(seed_path).unwrap()).unwrap();
    let parent = PathBuf::from(seed["fixture"].as_str().unwrap());
    let repo = parent.join("synthetic-repo");
    let head_path = repo.join(".git/worktrees/worker-owned/HEAD");
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: parent.join("workspaces"),
            profile_dir: parent.join("profile"),
            home_dir: parent.join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: Some(Arc::new(crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization)),
        },
        request_id: "req_m10_detached_upgrade".into(),
        now: "2026-10-29T10:00:00.000Z".into(),
    };
    let scope = Fn4RunConversations.resolve(
        &ctx, seed["workspace"].as_str().unwrap(), seed["conversation"].as_str(), None,
    ).unwrap();
    let checkout = scope.workspace_root.join(".creator-worktrees/worker-owned");
    let assigned = checkout.join("app");
    let previous = seed["previous"].as_str().unwrap();
    let head = seed["head"].as_str().unwrap();
    assert_eq!(std::fs::read_to_string(&head_path).unwrap().trim_end(), head);
    assert_eq!(
        codevalanche_projects::registry::capture_folder_identity(&assigned).unwrap(),
        seed["assignedIdentity"],
    );

    let (db, _) = codevalanche_store::Store::open(ctx.projects.profile_dir.join("missions.db"), Default::default()).unwrap();
    assert!(crate::native_composition::missions::install(Missions::new(
        MissionsStore::new(Arc::new(db)), Arc::new(IdlePorts { repo, checkout }),
    )));
    let store = open_project_journal(&ctx);
    let source_events = store.read_run(previous).unwrap();
    let legacy_request = source_events.iter().find(|event| event["kind"] == "tool.requested").unwrap();
    let legacy_proof = seed["workerExecutionFolderProof"].as_str().unwrap();
    assert_eq!(legacy_request["payload"]["workerExecutionFolderProof"].as_str(), Some(legacy_proof));
    assert!(legacy_request["payload"].get("projectExecutionFolderProof").is_none());

    let _update = install_cwd_host(&ctx, &store);
    let calls = Arc::new(Mutex::new(Vec::new()));
    let runtime = cwd_runtime(&scope.workspace_root, &store, &cwd_provider(calls.clone(), None, None));
    let outcome = resume_after_restart(&runtime, &ctx, &scope, previous);
    assert_eq!(outcome.outcome, "started", "{outcome:?}");
    let resumed = outcome.run_id.unwrap();
    let events = store.read_run(&resumed).unwrap();
    assert_cwd_answer(&events, &assigned);
    assert_eq!(*calls.lock().unwrap(), vec![dunce::canonicalize(&assigned).unwrap()]);
    let request = events.iter().find(|event| event["kind"] == "tool.requested").unwrap();
    let new_proof = request["payload"]["workerExecutionFolderProof"].as_str().unwrap();
    assert_ne!(new_proof, legacy_proof, "the old journal must exercise the compatibility match");
    assert_eq!(std::fs::read_to_string(&head_path).unwrap().trim_end(), head);
    assert_eq!(store.read_run(previous).unwrap(), source_events);
    runtime.revoke(&resumed).unwrap();
    eprintln!("M10_DETACHED_UPGRADE outcome=started model_acquisitions=1 head_unchanged=true source_journal_unchanged=true");
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scenario {
    Existing,
    First,
    Foreign,
    BranchChanged,
    RetainedBranch,
    RestartNeighbor,
    RestartBranch,
    ProjectRestartSwap,
    ProjectLegacy,
    DetachedCommit,
    DetachedNeighbor,
    WorkerLegacy,
}

fn read_project_seed() -> Value {
    serde_json::from_reader(std::fs::File::open(std::env::var_os(PROJECT_RESTART_SEED).unwrap()).unwrap()).unwrap()
}

fn replace_project(parent: &Path, root: &Path) {
    let replacement = parent.join("replacement-project");
    let displaced = parent.join("displaced-project");
    std::fs::create_dir(&replacement).unwrap();
    git(&replacement, &["init", "-q"]);
    std::fs::write(replacement.join("cwd-marker.txt"), NEIGHBOR_MARKER).unwrap();
    let id = codevalanche_projects::registry::capture_folder_identity(root).unwrap();
    std::fs::rename(root, &displaced).unwrap();
    std::fs::rename(&replacement, root).unwrap();
    std::fs::rename(displaced.join(".creator"), root.join(".creator")).unwrap();
    assert_ne!(codevalanche_projects::registry::capture_folder_identity(root).unwrap(), id);
    assert_eq!(std::fs::read_to_string(root.join("cwd-marker.txt")).unwrap(), NEIGHBOR_MARKER);
    eprintln!("M10_PROJECT_REPLACED same_path=true different_physical_identity=true");
}

fn open_project_journal(ctx: &AgentContext) -> Arc<RuntimeStore> {
    RuntimeStore::open(JournalConfig {
        root_dir: ctx.projects.profile_dir.join("journal"),
        owner_id: "cwd-fixture".into(), external_key: None, created_at: ctx.now.clone(),
    }).unwrap()
}

fn install_cwd_host(ctx: &AgentContext, store: &Arc<RuntimeStore>) -> Arc<crate::commands::authorities::update::UpdateAuthorityImpl> {
    crate::native_composition::agents_owners_host::bind_store(store.clone());
    install_guardian();
    let update = Arc::new(crate::commands::authorities::update::UpdateAuthorityImpl::new(crate::commands::authorities::update::UpdateConfig {
        proxy_origin: String::new(), user_data_path: ctx.projects.profile_dir.clone(),
        current_version: "cwd-fixture".into(), handoff: None,
    }));
    update.set_activity_for_test(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
    assert_eq!(update.register_backend_generation("52f65c24-d3a3-4ef2-84e7-73b10eb60a66")["ok"], true);
    assert!(crate::native_composition::agents_owners_host::bind_update_authority(&update));
    update
}

/// Off Windows every process starts below the turn guardian, built beside the
/// helper. Without it no process starts at all, and a test that expects a
/// refusal would pass for the wrong reason.
fn install_guardian() {
    if cfg!(windows) { return }
    let helper = PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").expect("qualified process helper required"));
    let supervisor = helper.with_file_name("codevalanche-process-supervisor");
    assert!(supervisor.is_file(), "build codevalanche-process-supervisor beside the helper");
    let _ = crate::commands::authorities::update::agent_turn_custody_control::TEST_TURN_GUARDIAN.set(supervisor);
}

fn cwd_provider(calls: Arc<Mutex<Vec<PathBuf>>>, override_cwd: Option<PathBuf>, before_launch: Option<BeforeLaunch>) -> Arc<Provider> {
    let helper = PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").expect("qualified process helper required"));
    let probe = helper.parent().unwrap().join("examples").join(format!("fn3_actor_probe{}",std::env::consts::EXE_SUFFIX));
    assert!(probe.is_file(), "the protocol fixture must exist");
    Arc::new(Provider { helper, probe, calls, override_cwd, before_launch })
}

fn cwd_runtime(root: &Path, store: &Arc<RuntimeStore>, provider: &Arc<Provider>) -> Arc<NativeRuntime> {
    let mut services = runtime_support::fixture_services(root);
    services.host = Arc::new(crate::native_composition::agents_owners_host::LateRunHost);
    services.conversations = Arc::new(Fn4RunConversations);
    services.ai = provider.clone();
    services.plans = provider.clone();
    services.artifacts = Arc::new(crate::native_composition::agents_owners_artifacts::NativeTurnArtifacts);
    NativeRuntime::new(store.clone(), services, Arc::new(RealClock))
}

fn restart_ordinary_project(scenario: Scenario) {
    let seed = read_project_seed();
    let parent = PathBuf::from(seed["fixture"].as_str().unwrap());
    let workspace = seed["workspace"].as_str().unwrap();
    let previous = seed["previous"].as_str().unwrap();
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: parent.join("workspaces"), profile_dir: parent.join("profile"),
            home_dir: parent.join("home"), tenant_id: "local-dev".into(), owner_id: "local-user".into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: Some(Arc::new(crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization)),
        },
        request_id: "req_m10_fresh_project".into(), now: "2026-10-29T10:00:00.000Z".into(),
    };
    let scope = Fn4RunConversations.resolve(&ctx, workspace, seed["conversation"].as_str(), None).unwrap();
    let store = open_project_journal(&ctx);
    let _update = install_cwd_host(&ctx, &store);
    let calls = Arc::new(Mutex::new(Vec::new()));
    let restarted = cwd_runtime(&scope.workspace_root, &store, &cwd_provider(calls.clone(), None, None));
    let outcome = resume_after_restart(&restarted, &ctx, &scope, previous);
    let acquired = calls.lock().unwrap().len();
    eprintln!("M10_PROJECT_RESTART outcome={} model_acquisitions={acquired}", outcome.outcome);
    if let Some(run) = outcome.run_id.as_deref() {
        if outcome.outcome == "started" {
            let marker = if scenario == Scenario::ProjectLegacy { PROJECT_MARKER } else { NEIGHBOR_MARKER };
            assert_cwd_marker(&restarted.store.read_run(run).unwrap(), &scope.workspace_root, marker);
        }
        restarted.revoke(run).unwrap();
    }
    if scenario == Scenario::ProjectLegacy {
        assert_eq!(acquired, 1);
        assert_eq!(outcome.outcome, "started", "{outcome:?}");
    } else {
        assert_eq!(acquired, 0, "restart reached the model in the replacement");
        assert_eq!(outcome.outcome, "not_dispatched", "{outcome:?}");
    }
}

fn git(repo: &std::path::Path, args: &[&str]) {
    let output = std::process::Command::new("git")
        .arg("-C").arg(repo).args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

fn make_worktree(repo: &std::path::Path, checkout: &std::path::Path, branch: &str, marker: &str) {
    // As the app does: Git 2.56 for Windows refuses a path that starts with `\\?\`.
    git(repo, &["worktree", "add", "-qb", branch, dunce::simplified(checkout).to_str().unwrap()]);
    std::fs::write(checkout.join("app/cwd-marker.txt"), marker).unwrap();
}

fn check_desktop_cwd(test: &str, scenario: Scenario) {
    let first_turn = scenario == Scenario::First;
    let wrong_folder = scenario == Scenario::Foreign;
    let project_run = matches!(scenario, Scenario::ProjectRestartSwap | Scenario::ProjectLegacy);
    // Process-wide production owners bind once. Keep this test isolated even
    // when an unfiltered shell test run also composes the application owners.
    const CHILD: &str = "CODEVALANCHE_SYNTHETIC_WORKER_CWD_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--exact").arg(format!("{}::{test}", module_path!().split_once("::").unwrap().1)).arg("--nocapture")
            .env(CHILD,"1").output().unwrap();
        print!("{}", String::from_utf8_lossy(&result.stdout));
        eprint!("{}", String::from_utf8_lossy(&result.stderr));
        assert!(String::from_utf8_lossy(&result.stdout).contains("running 1 test"), "the isolated child must execute this exact test");
        assert!(result.status.success(), "isolated real desktop cwd regression failed");
        return;
    }
    let mut f = Fixture::new();
    f.ctx.projects.authorization = Some(Arc::new(crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization));
    let root = dunce::canonicalize(f.ctx.projects.root(&f.manifest).unwrap()).unwrap();
    let checkout = root.join(".creator-worktrees/worker-owned");
    let neighbor = root.join(".creator-worktrees/worker-neighbor");
    let repo = dunce::canonicalize(f._temp.path()).unwrap().join("synthetic-repo");
    std::fs::create_dir_all(repo.join("app")).unwrap();
    std::fs::write(repo.join("app/cwd-marker.txt"), "repository baseline").unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["add", "app/cwd-marker.txt"]);
    git(&repo, &["-c", "user.name=CWD fixture", "-c", "user.email=fixture@invalid.example", "commit", "-qm", "fixture"]);
    if !first_turn {
        make_worktree(&repo, &checkout, "worker-owned", OWNED_MARKER);
    }
    make_worktree(&repo, &neighbor, "worker-neighbor", NEIGHBOR_MARKER);
    if matches!(scenario, Scenario::DetachedCommit | Scenario::DetachedNeighbor) {
        git(&checkout, &["switch", "-q", "--detach"]);
    }
    std::fs::write(root.join("cwd-marker.txt"), PROJECT_MARKER).unwrap();
    let assigned = checkout.join("app");
    let sibling = neighbor.join("app");
    let conversation = Fn4RunConversations.create(&f.ctx,&f.workspace,None).unwrap();
    let run_conversation = if project_run { Fn4RunConversations.create(&f.ctx,&f.workspace,None).unwrap() } else { conversation.clone() };
    let scope = Fn4RunConversations.resolve(&f.ctx,&f.workspace,Some(&run_conversation),None).unwrap();
    let root = scope.workspace_root.clone();
    let (db,_) = codevalanche_store::Store::open(f.ctx.projects.profile_dir.join("missions.db"),Default::default()).unwrap();
    let missions = MissionsStore::new(Arc::new(db));
    missions.ensure_project(NewProject { workspace_id:f.workspace.clone(), tenant_id:f.ctx.projects.tenant_id.clone(), owner_id:f.ctx.projects.owner_id.clone(), coordinator_conversation_id:crate::native_composition::missions::coordinator_conversation(&f.workspace), model_id:None, settings:Default::default(), migrated_from:None }).unwrap();
    if first_turn {
        missions.update_project(&f.workspace, |project| {
            project.settings.local_access = true;
            project.settings.isolated_agents.insert("agent-owned".into());
            Ok(())
        }).unwrap();
    }
    missions.insert_agents(vec![NewAgent { agent_id:"agent-owned".into(), workspace_id:f.workspace.clone(), conversation_id:conversation.clone(), title:"Existing worker".into(), instructions:"Keep existing files".into(), state:AgentState::Idle, worktree_path:(!first_turn).then(|| checkout.display().to_string()) }]).unwrap();
    missions.insert_agents(vec![NewAgent { agent_id:"agent-neighbor".into(), workspace_id:f.workspace.clone(), conversation_id:Fn4RunConversations.create(&f.ctx,&f.workspace,None).unwrap(), title:"Neighbor worker".into(), instructions:"Keep existing files".into(), state:AgentState::Idle, worktree_path:Some(neighbor.display().to_string()) }]).unwrap();
    assert!(crate::native_composition::missions::install(Missions::new(missions,Arc::new(IdlePorts { repo: repo.clone(), checkout: checkout.clone() }))));
    let store = open_project_journal(&f.ctx);
    let _update = install_cwd_host(&f.ctx, &store);
    let calls = Arc::new(Mutex::new(vec![]));
    let provider = cwd_provider(calls.clone(), wrong_folder.then(|| sibling.clone()),
        (scenario == Scenario::BranchChanged).then(|| -> BeforeLaunch {
            let checkout = checkout.clone();
            Box::new(move || git(&checkout, &["switch", "-qc", "worker-changed"]))
        }));
    let new_runtime = || cwd_runtime(&root, &store, &provider);
    let rt = new_runtime();
    if first_turn { assert!(!checkout.exists()); }
    let legacy_input = if scenario == Scenario::WorkerLegacy { &assigned } else { &root };
    let legacy = matches!(scenario, Scenario::ProjectLegacy | Scenario::WorkerLegacy);
    let run = run_turn_with_format(&rt, &f.ctx, &scope, legacy_input, legacy);
    let events = rt.store.read_run(&run).unwrap();
    let acquired = calls.lock().unwrap().clone();
    let model_folder = if project_run { &root } else { &assigned };
    assert_eq!(acquired, vec![dunce::canonicalize(model_folder).unwrap()]);
    if project_run {
        assert_cwd_marker(&events, &root, PROJECT_MARKER);
        let tool = events.iter().find(|e| e["kind"] == "tool.requested").unwrap();
        assert!(tool["payload"]["workerExecutionFolderProof"].is_null());
        assert_eq!(tool["payload"]["projectExecutionFolderProof"].is_null(), legacy);
        rt.revoke(&run).unwrap();
        let seed = json!({"fixture":f._temp.path(), "root":root, "workspace":f.workspace,
            "conversation":scope.conversation_id, "previous":run});
        std::fs::write(std::env::var_os(PROJECT_RESTART_SEED).unwrap(), seed.to_string()).unwrap();
        let _ = f._temp.keep();
        return;
    }
    if scenario == Scenario::WorkerLegacy {
        assert_cwd_answer(&events, &assigned);
        rt.revoke(&run).unwrap();
        drop(rt);
        let restarted = new_runtime();
        let outcome = resume_after_restart(&restarted, &f.ctx, &scope, &run);
        assert_eq!(calls.lock().unwrap().len(), 1, "legacy isolation without a proof reached the model");
        assert_eq!(outcome.outcome, "not_dispatched", "{outcome:?}");
        if let Some(run) = outcome.run_id.as_deref() {
            restarted.revoke(run).unwrap();
        }
        return;
    }
    if matches!(scenario, Scenario::Foreign | Scenario::BranchChanged) {
        assert!(!events.iter().any(|e| e["kind"] == "tool.resolved"), "an invalid launch reached the CLI fixture");
        let refusal = "claude_spawn_failed";
        assert!(events.iter().any(|e| e["kind"] == "tool.failed" && e["payload"]["error"]["code"] == refusal), "expected refusal at spawn: {events:?}");
    } else {
        assert_cwd_answer(&events, &assigned);
        assert!(rt.execution_status(&f.ctx, &run).unwrap().retained);
        if scenario == Scenario::RetainedBranch {
            git(&checkout, &["switch", "-qc", "worker-next-turn"]);
        }
        f.ctx.request_id = "req_cwd_saved_root".into();
        let continued = run_turn(&rt, &f.ctx, &scope, &checkout);
        assert_cwd_answer(&rt.store.read_run(&continued).unwrap(), &assigned);
        let timing = turn_start_trace::timing(&continued).unwrap();
        eprintln!("NATIVE_CWD_CONTINUATION {}", timing["outcome"]);
        assert_eq!(timing["outcome"], "kept_cli");
        rt.revoke(&continued).unwrap();
        if matches!(scenario, Scenario::Existing | Scenario::RestartNeighbor | Scenario::RestartBranch | Scenario::DetachedCommit | Scenario::DetachedNeighbor) {
            let displaced = checkout.with_file_name("worker-displaced");
            match scenario {
                Scenario::Existing | Scenario::DetachedCommit => {
                    let head_file = repo.join(".git/worktrees/worker-owned/HEAD");
                    let head = std::fs::read_to_string(&head_file).unwrap();
                    let folder = codevalanche_projects::registry::capture_folder_identity(&assigned).unwrap();
                    git(&checkout, &["-c", "user.name=CWD fixture", "-c", "user.email=fixture@invalid.example", "commit", "--allow-empty", "-qm", "advance worker HEAD"]);
                    if scenario == Scenario::DetachedCommit {
                        let next = std::fs::read_to_string(head_file).unwrap();
                        assert!(!head.starts_with("ref: ") && !next.starts_with("ref: "));
                        assert_ne!(head, next, "the ordinary commit must advance detached HEAD");
                        assert_eq!(codevalanche_projects::registry::capture_folder_identity(&assigned).unwrap(), folder);
                        eprintln!("M10_DETACHED_HEAD changed=true same_physical_folder=true");
                    }
                }
                Scenario::RestartNeighbor => {
                    git(&repo, &["worktree", "move", checkout.to_str().unwrap(), displaced.to_str().unwrap()]);
                    git(&displaced, &["switch", "-qc", "worker-displaced"]);
                    git(&neighbor, &["switch", "-q", "worker-owned"]);
                    git(&repo, &["worktree", "move", neighbor.to_str().unwrap(), checkout.to_str().unwrap()]);
                    eprintln!("NATIVE_CWD_RESTART neighbor moved to saved path on branch worker-owned");
                }
                Scenario::DetachedNeighbor => {
                    git(&neighbor, &["switch", "--detach", "-q"]);
                    let same_commit = std::fs::read_to_string(repo.join(".git/worktrees/worker-owned/HEAD")).unwrap();
                    assert_eq!(std::fs::read_to_string(repo.join(".git/worktrees/worker-neighbor/HEAD")).unwrap(), same_commit);
                    let original = codevalanche_projects::registry::capture_folder_identity(&assigned).unwrap();
                    git(&repo, &["worktree", "move", checkout.to_str().unwrap(), displaced.to_str().unwrap()]);
                    git(&repo, &["worktree", "move", neighbor.to_str().unwrap(), checkout.to_str().unwrap()]);
                    assert_ne!(codevalanche_projects::registry::capture_folder_identity(&assigned).unwrap(), original);
                    eprintln!("M10_DETACHED_REPLACED same_commit=true different_physical_folder=true");
                }
                Scenario::RestartBranch => git(&checkout, &["switch", "-qc", "worker-other"]),
                _ => unreachable!(),
            }
            let calls_before = calls.lock().unwrap().len();
            drop(rt);
            let restarted = new_runtime();
            let outcome = resume_after_restart(&restarted, &f.ctx, &scope, &continued);
            if matches!(scenario, Scenario::Existing | Scenario::DetachedCommit) {
                assert_eq!(outcome.outcome, "started", "{outcome:?}");
                let resumed = outcome.run_id.unwrap();
                assert_cwd_answer(&restarted.store.read_run(&resumed).unwrap(), &assigned);
                let timing = turn_start_trace::timing(&resumed).unwrap();
                eprintln!("NATIVE_CWD_RESTART {}", timing["outcome"]);
                assert_eq!(timing["outcome"], "started");
                restarted.revoke(&resumed).unwrap();
            } else {
                if let Some(resumed) = &outcome.run_id {
                    let events = restarted.store.read_run(resumed).unwrap();
                    let answer = events.iter().find(|e| e["kind"] == "tool.resolved")
                        .map(|e| &e["payload"]["output"]["assistantMessage"]);
                    eprintln!("NATIVE_CWD_RESTART outcome={} process_answer={answer:?}", outcome.outcome);
                    restarted.revoke(resumed).unwrap();
                }
                if matches!(scenario, Scenario::RestartNeighbor | Scenario::DetachedNeighbor) {
                    if scenario == Scenario::RestartNeighbor {
                        git(&checkout, &["switch", "-q", "worker-neighbor"]);
                        git(&displaced, &["switch", "-q", "worker-owned"]);
                    }
                    git(&repo, &["worktree", "move", checkout.to_str().unwrap(), neighbor.to_str().unwrap()]);
                    git(&repo, &["worktree", "move", displaced.to_str().unwrap(), checkout.to_str().unwrap()]);
                }
                let acquired = calls.lock().unwrap().len() - calls_before;
                eprintln!("NATIVE_CWD_RESTART outcome={} model_acquisitions={acquired}", outcome.outcome);
                assert_eq!(acquired, 0, "restart reached the model after the assigned folder changed");
                assert_eq!(outcome.outcome, "not_dispatched", "{outcome:?}");
            }
        }
    }
    assert_eq!(std::fs::read_to_string(root.join("cwd-marker.txt")).unwrap(), "MAIN owner bytes");
    assert_eq!(std::fs::read_to_string(assigned.join("cwd-marker.txt")).unwrap(), OWNED_MARKER);
    assert_eq!(std::fs::read_to_string(sibling.join("cwd-marker.txt")).unwrap(), NEIGHBOR_MARKER);
}

fn assert_cwd_answer(events: &[Value], assigned: &Path) {
    assert_cwd_marker(events, assigned, OWNED_MARKER);
}

fn assert_cwd_marker(events: &[Value], assigned: &Path, marker: &str) {
    let answer = events.iter().find(|e|e["kind"]=="tool.resolved").unwrap_or_else(|| panic!("the exact assigned subfolder could not start: {events:?}"))["payload"]["output"]["assistantMessage"].as_str().unwrap();
    let actual:Value = serde_json::from_str(answer).unwrap();
    eprintln!("ACTUAL_NATIVE_CWD_PROBE {actual}");
    assert_eq!(dunce::canonicalize(actual["cwd"].as_str().unwrap()).unwrap(),dunce::canonicalize(&assigned).unwrap());
    assert_eq!(actual["relative"], marker);
}

fn run_turn(rt: &Arc<NativeRuntime>, ctx: &AgentContext, scope: &RunScope, input_folder: &Path) -> String {
    run_turn_with_format(rt, ctx, scope, input_folder, false)
}

fn run_turn_with_format(rt: &Arc<NativeRuntime>, ctx: &AgentContext, scope: &RunScope, input_folder: &Path, legacy: bool) -> String {
    let run = rt.admit(ctx,&json!({"action":"start_run","workspace":scope.workspace(),"acceptedPrompt":"Report implicit cwd","goal":"Report implicit cwd"})).unwrap().run_id;
    assert!(!run.starts_with("run_missions_"));
    let input = json!({"workspaceRoot":input_folder,"prompt":"Report implicit cwd","modelChoice":{"connectionId":"fixture","driverId":"fixture","modelId":"fixture-model","harnessId":"claude-code"},"nativePermission":{"contractId":"claude-code","value":"bypassPermissions","native":{"permissionMode":"bypassPermissions"}}});
    if legacy {
        codevalanche_agent_runtime::runtime::operations::append_tool(
            &rt.store, &run, "tool.requested", &json!({
                "toolCallId":"tool_fixture_legacy", "capabilityId":"external_agent.run",
                "providerId":"external-agent", "input":input,
                "cancelPolicy":codevalanche_agent_runtime::runtime::policy::default_cancel_policy("external_agent.run"),
            }), &ctx.now, rt.store.owner_id(), &uuid::Uuid::new_v4().to_string(),
        ).unwrap();
    } else {
        rt.request_tool(ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":input})).unwrap();
    }
    rt.execute(ctx,&run).unwrap();
    wait_for_turn(rt, ctx, &run);
    run
}

fn wait_for_turn(rt: &Arc<NativeRuntime>, ctx: &AgentContext, run: &str) {
    let deadline = Instant::now()+Duration::from_secs(15);
    loop {
        let state = rt.state(ctx,run).unwrap().try_value().unwrap();
        if state["status"] == "waiting_approval" {
            let approval = rt.store.read_run(run).unwrap().into_iter().find(|e| e["kind"]=="approval.requested").unwrap()["payload"].clone();
            rt.approve(ctx,run,&json!({"approvalId":approval["approvalId"],"scope":"terminal.exec","grant":"auto"})).unwrap();
        }
        if !rt.execution_status(ctx,run).unwrap().running { break }
        assert!(Instant::now()<deadline,"native fixture never settled: {state}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

struct PreviousProcess;

impl ProcessLiveness for PreviousProcess {
    fn alive(&self, _: u32) -> AgentResult<bool> { Ok(false) }
}

impl ParkedTrace for PreviousProcess {
    fn trace(&self, _: &str, _: &str, _: Value) {}
}

fn resume_after_restart(rt: &Arc<NativeRuntime>, ctx: &AgentContext, scope: &RunScope, previous: &str) -> codevalanche_agent_runtime::runtime::restart_resume::ResumeOutcome {
    let ledger = NativeParkedLedger::new(
        ctx.projects.profile_dir.clone(),
        7,
        "new-cwd-runtime".into(),
        Arc::new(RealClock),
        Arc::new(PreviousProcess),
        Arc::new(PreviousProcess),
    ).unwrap();
    let session = "11111111-1111-4111-8111-111111111111";
    let previous_work = json!({
        "v": 1, "state": "parked", "sessionId": session, "runId": previous,
        "workspaceId": scope.workspace_id, "conversationId": scope.conversation_id,
        "ownerPid": 424242, "ownerToken": "old-cwd-runtime", "taskCount": 1,
        "parkedAt": ctx.now, "droppedAt": null, "tasks": [{"id": "fixture-task", "startedAt": ctx.now}],
    });
    std::fs::write(ledger.record_path(session).unwrap(), previous_work.to_string()).unwrap();
    let mut outcome = rt.resume_work_stopped_by_restart(&ledger, &ResumeScope {
        base: &ctx.projects,
        tenants: &[scope.tenant_id.clone()],
        veto: &|_, _| false,
        interrupted_veto: None,
    }).unwrap();
    assert_eq!(outcome.len(), 1, "{outcome:?}");
    let outcome = outcome.pop().unwrap();
    if outcome.outcome == "started" {
        wait_for_turn(rt, ctx, outcome.run_id.as_deref().unwrap());
    }
    outcome
}

#[path = "agents_results_list_tests.rs"]
mod agents_results_list;
#[path = "probe_n_shell_start_tests.rs"]
mod probe_n_shell_start_tests;
