//! N13: while the copy of one agent is being made, the whole app waits. A copy
//! of one project's repository must not hold the reads and the file saves of
//! another project.
//!
//! One test in this file: it puts its own `git` first on PATH, and the app
//! looks Git up once per process.
#![cfg(unix)]
use codevalanche_projects::{files, git, studio, ProjectsContext};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::mpsc,
    time::{Duration, Instant},
};

const PATIENCE: Duration = Duration::from_secs(5);

fn project(ctx: &ProjectsContext, id: &str) -> Value {
    let root = ctx.workspace_dir(id).unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let manifest = json!({"id":id,"tenantId":"fixture","ownerId":"owner","rootDir":root,"name":id,"slug":id,"templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    codevalanche_projects::fs::write_json(&root.join(".creator/workspace.json"), &manifest).unwrap();
    manifest
}

/// A `git` that stops at `worktree add` until `release` exists; anything else
/// is the real Git.
fn slow_git(bin: &Path, started: &Path, release: &Path) {
    let real = std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p| p.join("git")).find(|p| p.is_file()).expect("git");
    std::fs::create_dir_all(bin).unwrap();
    let script = format!(
        "#!/bin/sh\ncase \" $* \" in *\" worktree add \"*) : > '{}'; while [ ! -e '{}' ]; do sleep 0.05; done;; esac\nexec '{}' \"$@\"\n",
        started.display(), release.display(), real.display(),
    );
    std::fs::write(bin.join("git"), script).unwrap();
    std::fs::set_permissions(bin.join("git"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = std::env::join_paths(std::iter::once(bin.to_path_buf()).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
    std::env::set_var("PATH", path);
}

fn save(ctx: &ProjectsContext, m: &Value, name: &str) {
    files::handle(ctx, m, "PUT", "files", &BTreeMap::new(), &json!({"path":name,"content":"words\n","expectedPreviousContentSha256":"absent"})).unwrap();
}

/// Whether `work` ended while the copy was still held.
fn ends(work: impl FnOnce() + Send + 'static) -> bool {
    let (done, wait) = mpsc::channel();
    std::thread::spawn(move || { work(); let _ = done.send(()); });
    wait.recv_timeout(PATIENCE).is_ok()
}

#[test]
fn probe_n13_a_copy_being_made_does_not_hold_another_project() {
    let parent = std::env::var_os("FN1_TEST_ROOT").map(PathBuf::from).expect("FN1_TEST_ROOT must name worktree-local test storage");
    std::fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-12-23T00:00:00.000Z".into(),
        authorization: None,
    };
    let (started, release) = (temp.path().join("started"), temp.path().join("release"));
    slow_git(&temp.path().join("bin"), &started, &release);

    let (copied, other) = (project(&ctx, "copied"), project(&ctx, "other"));
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    for args in [&["init", "--initial-branch", "main"][..], &["config", "user.name", "Fixture"], &["config", "user.email", "fixture@example.test"], &["add", "a.txt"], &["commit", "-m", "fixture"]] {
        git::run(&repo, args).unwrap();
    }

    // Control: with no copy being made, the other project reads and saves in time.
    let (c, m) = (ctx.clone(), other.clone());
    assert!(ends(move || { studio::durability(&c, &m).unwrap(); save(&c, &m, "before.txt"); }), "control: the other project works on its own");

    let (c, m, r) = (ctx.clone(), copied.clone(), repo.clone());
    let copy = std::thread::spawn(move || git::handle_owned_worktree_in(&c, &m, &r, "agent-one",
        &json!({"action":"worktree-create","branch":"projects/worker-one","createBranch":true,"startPoint":"HEAD","worktreeSource":"commit","reuseOwn":true})).unwrap());
    let deadline = Instant::now() + Duration::from_secs(30);
    while !started.exists() {
        assert!(Instant::now() < deadline && !copy.is_finished(), "control: the copy must reach Git");
        std::thread::park_timeout(Duration::from_millis(20));
    }

    let (c, m) = (ctx.clone(), other.clone());
    let read = ends(move || { studio::durability(&c, &m).unwrap(); });
    let (c, m) = (ctx.clone(), other.clone());
    let saved = ends(move || save(&c, &m, "during.txt"));
    assert!(!copy.is_finished(), "control: the copy was still being made all along");
    std::fs::write(&release, "").unwrap();
    let answer = copy.join().unwrap();
    let result = if answer["result"].is_object() { &answer["result"] } else { &answer };
    assert_eq!(result["ok"], true, "control: the copy itself is good: {answer}");

    assert!(read && saved, "N13: while one agent's copy was being made, another project waited for it (read answered: {read}, file saved: {saved})");
}
