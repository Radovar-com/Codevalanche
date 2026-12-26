//! n10-G1a (K10.1, K10.2): a project whose repository is in a subfolder (the
//! real case: `Desktop\SampleApp` holds it in `Creator\`) gets agents' own
//! checkouts from that repository, and they stay under the project folder's
//! `.creator-worktrees/`, the one place the app admits checkouts from.
use codevalanche_projects::{git, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::{Path, PathBuf}};

fn sandbox() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::env::var_os("FN1_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools"));
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let root = dir.path().join("workspaces/local-dev/cws_fixture");
    std::fs::create_dir_all(&root).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("workspaces"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-14T15:00:00.000Z".into(),
        authorization: None,
    };
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn1/search-node-oracle.json")).unwrap();
    let mut m = fixture["workspace"].clone();
    m["id"] = json!("cws_fixture");
    m["rootDir"] = json!(root);
    m["createdAt"] = json!(ctx.now);
    m["updatedAt"] = json!(ctx.now);
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    std::fs::write(root.join(".creator/workspace.json"), serde_json::to_vec_pretty(&m).unwrap()).unwrap();
    (dir, ctx, m)
}

fn result(answer: &Value) -> &Value {
    if answer["result"].is_object() { &answer["result"] } else { answer }
}

#[test]
fn n10_g1a_projects_checkout_from_a_subfolder_repository_stays_under_the_project() {
    let (_dir, ctx, m) = sandbox();
    let project = ctx.root(&m).unwrap();
    // The project folder is not a repository; the repository is `Creator/`.
    let repo = project.join("Creator");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("hello.txt"), "fixture\n").unwrap();
    git::run(&repo, &["add", "hello.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let head = git::run(&repo, &["rev-parse", "HEAD"]).unwrap();

    // Before: the project folder's own request cannot make a checkout.
    let request = json!({"action":"worktree-create","branch":"projects/worker-0123456789abcdef1234","createBranch":true,"startPoint":"HEAD"});
    let refused = git::handle(&ctx, &m, "POST", "", &BTreeMap::new(), &request);
    assert!(refused.is_err() || result(refused.as_ref().unwrap())["ok"] == false, "{refused:?}");

    let answer = git::handle_worktree_in(&ctx, &m, &repo, &request).unwrap();
    let made = result(&answer);
    assert_eq!(made["ok"], true, "{answer}");
    let checkout = PathBuf::from(made["worktreePath"].as_str().unwrap());
    let place = project.join(".creator-worktrees").canonicalize().unwrap();
    assert_eq!(checkout.parent().unwrap().canonicalize().unwrap(), place, "under the project folder's .creator-worktrees");
    assert_eq!(git::run(&checkout, &["rev-parse", "HEAD"]).unwrap(), head, "made from that repository");
    assert!(checkout.join("hello.txt").is_file());

    // Removed again through the same repository (it changed nothing).
    let remove = json!({"action":"worktree-remove","worktreePath":checkout,"originalBranch":"main"});
    let removed = git::handle_worktree_in(&ctx, &m, &repo, &remove).unwrap();
    assert_eq!(result(&removed)["ok"], true, "{removed}");
    assert!(!checkout.exists());

    // Nothing else goes through this door.
    let other = git::handle_worktree_in(&ctx, &m, &repo, &json!({"action":"commit","message":"x"}));
    assert!(other.is_err());
}
