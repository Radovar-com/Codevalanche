//! n10 Z9: the app's own checkout for one conversation, asked for again
//! (the app closed after Git made it and before the app wrote it down), is
//! found again with `reuseOwn` instead of a second checkout that leaves the
//! first without its agent. Without `reuseOwn` nothing changes.
use codevalanche_projects::{git, ProjectsContext};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn sandbox() -> (tempfile::TempDir, ProjectsContext, Value, PathBuf) {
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
        now: "2026-11-15T13:00:00.000Z".into(),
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
    let repo = ctx.root(&m).unwrap().join("Creator");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("hello.txt"), "fixture\n").unwrap();
    git::run(&repo, &["add", "hello.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    (dir, ctx, m, repo)
}

fn made(answer: &Value) -> PathBuf {
    let r = if answer["result"].is_object() { &answer["result"] } else { answer };
    assert_eq!(r["ok"], true, "{answer}");
    PathBuf::from(r["worktreePath"].as_str().unwrap())
}

const BRANCH: &str = "projects/worker-0123456789abcdef1234";

#[test]
fn n10_z9_projects_the_same_own_checkout_asked_again_is_found_not_made_twice() {
    let (_dir, ctx, m, repo) = sandbox();
    let ask = json!({"action":"worktree-create","branch":BRANCH,"createBranch":true,"startPoint":"HEAD","reuseOwn":true});
    let first = made(&git::handle_worktree_in(&ctx, &m, &repo, &ask).unwrap());
    let again = git::handle_worktree_in(&ctx, &m, &repo, &ask).unwrap();
    assert_eq!(made(&again).canonicalize().unwrap(), first.canonicalize().unwrap(), "{again}");
    let list = git::run(&repo, &["worktree", "list", "--porcelain"]).unwrap();
    assert_eq!(list.matches("worktree ").count(), 2, "the repository and one checkout: {list}");
}

#[test]
fn n10_z9_projects_a_branch_left_without_its_checkout_is_checked_out_again_as_it_is() {
    let (_dir, ctx, m, repo) = sandbox();
    let ask = json!({"action":"worktree-create","branch":BRANCH,"createBranch":true,"startPoint":"HEAD","reuseOwn":true});
    let first = made(&git::handle_worktree_in(&ctx, &m, &repo, &ask).unwrap());
    std::fs::write(first.join("work.txt"), "agent work\n").unwrap();
    git::run(&first, &["add", "work.txt"]).unwrap();
    git::run(&first, &["commit", "-m", "agent work"]).unwrap();
    let tip = git::run(&first, &["rev-parse", "HEAD"]).unwrap();
    git::run(&repo, &["worktree", "remove", first.to_str().unwrap()]).unwrap();
    let again = made(&git::handle_worktree_in(&ctx, &m, &repo, &ask).unwrap());
    assert_eq!(git::run(&again, &["rev-parse", "HEAD"]).unwrap(), tip, "the agent's commit is there");
    assert_eq!(git::run(&again, &["symbolic-ref", "--short", "HEAD"]).unwrap().trim(), BRANCH, "not renamed");
}

#[test]
fn n10_z9_projects_without_reuse_own_a_taken_name_still_gets_a_new_checkout() {
    let (_dir, ctx, m, repo) = sandbox();
    let ask = json!({"action":"worktree-create","branch":BRANCH,"createBranch":true,"startPoint":"HEAD"});
    let first = made(&git::handle_worktree_in(&ctx, &m, &repo, &ask).unwrap());
    let second = made(&git::handle_worktree_in(&ctx, &m, &repo, &ask).unwrap());
    assert_ne!(first, second);
}
