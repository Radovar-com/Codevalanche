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
