//! Activity on a computer with no Git. In its own process: the Git program is
//! looked up once per process, so PATH is emptied before the first Git call.
use codevalanche_projects::{git, ProjectsContext};
use serde_json::{json, Value};

#[test]
fn activity_says_git_is_missing_and_not_that_the_folder_is_not_a_repository() {
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("PATH", dir.path());
    let root = dir.path().join("workspaces/local-dev/cws_fixture");
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("workspaces"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-14T15:00:00.000Z".into(),
        authorization: None,
    };
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../../tests/fixtures/fn1/search-node-oracle.json")).unwrap();
    let mut project = fixture["workspace"].clone();
    project["id"] = json!("cws_fixture");
    project["rootDir"] = json!(root);
    std::fs::write(root.join(".creator/workspace.json"), project.to_string()).unwrap();
    let query = std::collections::BTreeMap::from([("view".to_owned(), "activity-git".to_owned())]);
    let answer = git::handle(&ctx, &project, "GET", "git", &query, &Value::Null).unwrap();
    assert_eq!(answer["state"]["initialized"], false, "{answer}");
    assert_eq!(answer["state"]["gitMissing"], true, "{answer}");
    // Changes refuses with the code the screen shows as "Git is missing", never with
    // "not a repository yet", which would offer a step that cannot succeed.
    let query = std::collections::BTreeMap::from([("view".to_owned(), "changes".to_owned())]);
    let refused = git::handle(&ctx, &project, "GET", "git", &query, &Value::Null).unwrap_err();
    assert_eq!(refused.code, "git_not_installed", "{}", refused.message);
    assert_eq!(git::initialize_repository(&root).unwrap_err().code, "git_not_installed");
    assert!(!root.join(".git").exists());
}
