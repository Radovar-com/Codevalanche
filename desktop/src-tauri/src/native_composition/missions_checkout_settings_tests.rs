use super::*;
use codevalanche_agent_runtime::{JournalConfig, RealClock, RuntimeStore};
use codevalanche_missions::{Lifecycle, Settings};
use codevalanche_projects::git;
use std::fs;

#[allow(dead_code)]
#[path = "../../../native/rust/codevalanche-agent-runtime/tests/support/run_runtime.rs"]
mod runtime_support;

const CONVERSATION: &str = "mission-settings-checkout";

struct Fixture {
    _temp: tempfile::TempDir,
    ports: Arc<ShellPorts>,
    project: Project,
    repo: PathBuf,
    implicit: PathBuf,
    explicit: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let parent =
            PathBuf::from(std::env::var_os("FN1_TEST_ROOT").expect("synthetic fixture root"));
        let temp = tempfile::tempdir_in(dunce::canonicalize(parent).unwrap()).unwrap();
        let base = ProjectsContext {
            storage_root: temp.path().join("workspaces"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-12-02T00:00:00.000Z".into(),
            authorization: Some(Arc::new(
                crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization,
            )),
        };
        let repo = base.home_dir.join("repo");
        for dir in [&base.storage_root, &base.profile_dir, &repo] {
            fs::create_dir_all(dir).unwrap();
        }
        git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
        git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
        git::run(&repo, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        fs::write(repo.join("fixture.txt"), "only synthetic data\n").unwrap();
        git::run(&repo, &["add", "--", "fixture.txt"]).unwrap();
        git::run(&repo, &["commit", "--no-verify", "-m", "Fixture"]).unwrap();
        let made = registry::handle(
            &base,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":"Missions Settings fixture","rootDir":repo}),
        )
        .unwrap();
        let project = Project {
            workspace_id: made["workspace"]["id"].as_str().unwrap().into(),
            tenant_id: base.tenant_id.clone(),
            owner_id: base.owner_id.clone(),
            coordinator_conversation_id: "fixture-coordinator".into(),
            lifecycle: Lifecycle::Active,
            model_id: None,
            settings: Settings::default(),
            settings_revision: 0,
            autonomy: None,
            autonomy_revision: 0,
            data_policy: None,
            data_policy_revision: 0,
            coordinator_run_id: None,
            revision: 0,
            migrated_from: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        };
        let journal = RuntimeStore::open(JournalConfig {
            root_dir: base.profile_dir.join("journal"),
            owner_id: "mission-settings-fixture".into(),
            external_key: None,
            created_at: base.now.clone(),
        })
        .unwrap();
        let services = runtime_support::fixture_services(temp.path());
        let runtime = NativeRuntime::new(journal, services, Arc::new(RealClock));
        let implicit = base.profile_dir.join("settings.json");
        write_prefix(&implicit, "implicit");
        let explicit = temp.path().join("selected-settings.json");
        let values = BTreeMap::from([(
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
            explicit.to_string_lossy().into_owned(),
        )]);
        let ports = compose_ports(&values, runtime, base);
        Self {
            _temp: temp,
            ports,
            project,
            repo,
            implicit,
            explicit,
        }
    }
}

fn write_prefix(path: &Path, prefix: &str) {
    let document = json!({"schemaVersion":"1.0.0","providers":[],"git":{"branchPrefix":prefix}});
    fs::write(path, document.to_string()).unwrap();
}

#[test]
fn mission_checkout_settings_uses_the_explicit_branch_prefix() {
    let fixture = Fixture::new();
    write_prefix(&fixture.explicit, "selected");
    let original_implicit = fs::read(&fixture.implicit).unwrap();
    let original_explicit = fs::read(&fixture.explicit).unwrap();

    let checkout = fixture
        .ports
        .create_worktree(&fixture.project, CONVERSATION)
        .unwrap();
    let checkout = Path::new(&checkout);
    let branch = git::run(checkout, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap();
    assert_eq!(
        branch.trim(),
        format!("selected/projects/worker-{}", hex(CONVERSATION, 20))
    );
    assert!(git::registered_worktree(&fixture.repo, checkout));
    assert!(dunce::canonicalize(checkout)
        .unwrap()
        .starts_with(&fixture.ports.base.profile_dir));
    assert_eq!(fs::read(&fixture.implicit).unwrap(), original_implicit);
    assert_eq!(fs::read(&fixture.explicit).unwrap(), original_explicit);
}

#[test]
fn mission_checkout_settings_refuses_a_missing_explicit_document() {
    let fixture = Fixture::new();
    let original_implicit = fs::read(&fixture.implicit).unwrap();
    let copies = || git::run(&fixture.repo, &["worktree", "list", "--porcelain"]).unwrap();
    let before = copies();

    let error = fixture
        .ports
        .create_worktree(&fixture.project, CONVERSATION)
        .unwrap_err();

    assert_eq!(error.status, 409);
    assert_eq!(error.code, "missions_worktree_failed");
    assert_eq!(copies(), before);
    assert!(!fixture.explicit.exists());
    assert_eq!(fs::read(&fixture.implicit).unwrap(), original_implicit);
}

/// The process-wide engine and ports bind once: each of these runs alone in its own process.
fn alone(name: &str, test: impl FnOnce()) {
    const CHILD: &str = "CODEVALANCHE_SYNTHETIC_AGENT_ACCESS_CHILD";
    if std::env::var_os(CHILD).is_some() {
        return test();
    }
    let result = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "--nocapture", &format!("{}::{name}", module_path!().split_once("::").unwrap().1)])
        .env(CHILD, "1")
        .output()
        .unwrap();
    let said = format!("{}{}", String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
    assert!(said.contains("running 1 test") && result.status.success(), "{said}");
}

/// The fixture's project with two agents, each in the copy the app made for it.
struct Agents {
    fixture: Fixture,
    ctx: AgentContext,
    scope: RunScope,
    own: PathBuf,
    neighbor: PathBuf,
}

impl Agents {
    fn new() -> Self {
        let fixture = Fixture::new();
        write_prefix(&fixture.explicit, "");
        let (ports, project) = (&fixture.ports, &fixture.project);
        let (db, _) = codevalanche_store::Store::open(ports.base.profile_dir.join("missions.db"), Default::default()).unwrap();
        let store = codevalanche_missions::MissionsStore::new(Arc::new(db));
        store.ensure_project(codevalanche_missions::model::NewProject {
            workspace_id: project.workspace_id.clone(),
            tenant_id: project.tenant_id.clone(),
            owner_id: project.owner_id.clone(),
            coordinator_conversation_id: project.coordinator_conversation_id.clone(),
            model_id: None,
            settings: Settings { local_access: true, ..Settings::default() },
            migrated_from: None,
        }).unwrap();
        let agent = |id: &str| {
            let conversation = ports.create_conversation(project, id, id).unwrap();
            let copy = ports.create_worktree(project, &conversation).unwrap();
            store.insert_agents(vec![codevalanche_missions::model::NewAgent {
                agent_id: id.into(), workspace_id: project.workspace_id.clone(), conversation_id: conversation.clone(), title: id.into(),
                instructions: "Look".into(), state: codevalanche_missions::AgentState::Idle, worktree_path: Some(copy.clone()),
            }]).unwrap();
            (conversation, PathBuf::from(copy))
        };
        let (conversation, own) = agent("own");
        let (_, neighbor) = agent("neighbor");
        assert!(PORTS.set(ports.clone()).is_ok());
        assert!(install(Missions::new(store, ports.clone())));
        let ctx = ports.context(project, "req_agent_access");
        let scope = RunScope {
            tenant_id: project.tenant_id.clone(), actor_id: project.owner_id.clone(), workspace_id: project.workspace_id.clone(),
            workspace_root: fixture.repo.clone(), conversation_id: conversation,
        };
        Self { fixture, ctx, scope, own, neighbor }
    }

    fn folder(&self, name: &str) -> String {
        let path = self.fixture.ports.base.home_dir.join(name);
        fs::create_dir_all(&path).unwrap();
        dunce::canonicalize(path).unwrap().to_string_lossy().into_owned()
    }

    fn set(&self, change: impl FnOnce(&mut Settings) + Send + 'static) {
        engine().unwrap().store.update_project(&self.scope.workspace_id, |p| { change(&mut p.settings); Ok(()) }).unwrap();
    }

    fn request(&self, tool_call: &str, root: &Path, folders: &[&str], permission: Value) -> codevalanche_agent_runtime::runtime::NativeToolRequest {
        codevalanche_agent_runtime::runtime::NativeToolRequest {
            run_id: "run_access".into(), tool_call_id: tool_call.into(), capability_id: "external_agent.run".into(), provider_id: "external-agent".into(),
            input: json!({"workspaceRoot": root, "nativePermission": permission, "modelChoice": {"harnessId": "claude-code"},
                "executionContext": {"additionalFolderPaths": folders, "environment": null}}),
            operation: Value::Null, policy_context: json!({"workspace": self.scope.workspace()}),
            user_question_resume: None, effective_effort: None, quota_replay: None, accepted_material: None,
        }
    }

    fn folders(&self, scope: &RunScope, root: &Path, folders: &[&str]) -> Result<Vec<String>, String> {
        let request = self.request("tool_access", root, folders, Value::Null);
        super::super::super::agents_owners_folders::additional_directories(&self.ctx, scope, &request)
            .map(|dirs| dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect())
            .map_err(|error| error.code)
    }
}

/// N12: an agent of a Git project with an extra folder never started, its own copy was refused.
#[test]
fn an_agent_in_its_own_copy_gets_the_projects_extra_folder_and_no_other_root_does() {
    alone("an_agent_in_its_own_copy_gets_the_projects_extra_folder_and_no_other_root_does", || {
        let a = Agents::new();
        let (extra, foreign) = (a.folder("extra"), a.folder("foreign"));
        let project = a.fixture.repo.to_string_lossy().into_owned();
        let given = [extra.as_str(), project.as_str(), extra.as_str()];
        assert_eq!(a.folders(&a.scope, &a.own, &given), Ok(vec![extra.clone()]), "its copy: the extra folder only, never the project folder");
        assert_eq!(a.folders(&a.scope, &a.fixture.repo, &given), Ok(vec![extra.clone()]), "the project folder, as before");
        let mismatch = Err("workspace_execution_context_base_mismatch".to_owned());
        for root in [Path::new(&foreign), &a.neighbor, a.own.parent().unwrap(), &a.own.join("gone")] {
            assert_eq!(a.folders(&a.scope, root, &given), mismatch, "{}", root.display());
        }
        // Another person, and the same folder once Git no longer knows it as this agent's copy.
        assert_eq!(a.folders(&RunScope { actor_id: "someone".into(), ..a.scope.clone() }, &a.own, &given), mismatch);
        assert_eq!(a.folders(&RunScope { conversation_id: "cwc_other".into(), ..a.scope.clone() }, &a.own, &given), mismatch);
        fs::remove_file(a.own.join(".git")).unwrap();
        assert_eq!(a.folders(&a.scope, &a.own, &given), mismatch);
    });
}

/// N14: a permission or folder withdrawn while the agent's copy was prepared was still used.
#[test]
fn an_agents_run_starts_only_with_the_access_the_project_has_now() {
    alone("an_agents_run_starts_only_with_the_access_the_project_has_now", || {
        let a = Agents::new();
        let (extra, kept) = (a.folder("extra"), a.folder("kept"));
        let started = |tool_call: &str, permission: &str| {
            let permission = native_permission("claude-code", permission).unwrap();
            let request = a.request(tool_call, &a.own, &[&extra, &kept], permission);
            super::super::super::agents_owners_folders::additional_directories(&a.ctx, &a.scope, &request)
                .map(|dirs| dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect::<Vec<_>>())
                .map_err(|error| error.code)
        };
        let run = format!("missions_external_{}", run_id_for("missions:own:first"));
        assert_eq!(started(&run, "bypassPermissions"), Ok(vec![extra.clone(), kept.clone()]));

        let gone = extra.clone();
        a.set(move |s| s.removed_folder_paths = vec![gone]);
        assert_eq!(started(&run, "bypassPermissions"), Ok(vec![kept.clone()]), "a folder taken out is not given");

        a.set(|s| s.local_access = false);
        assert_eq!(started(&run, "bypassPermissions"), Err("missions_access_changed".into()));
        assert_eq!(started(&run, "default"), Ok(vec![]), "the mode the project has now, without the folders");
        assert_eq!(started("external_run_owner", "bypassPermissions"), Ok(vec![extra.clone(), kept.clone()]), "the owner's own turn, as before");
        assert_eq!(failure_class_of("missions_access_changed"), Some(codevalanche_missions::FailureClass::Transient));

        engine().unwrap().store.transaction(|conn, _| {
            conn.execute("UPDATE missions_projects SET settings='{\"goal\":5}'", [])?;
            Ok(())
        }).unwrap();
        assert_eq!(started(&run, "default"), Err("missions_access_changed".into()), "settings that cannot be read start nothing");
    });
}
