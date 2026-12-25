use codevalanche_projects::{git, ProjectsContext};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn native_git_path(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy();
    let plain = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_owned()
    };
    plain.replace('\\', "/")
}
fn sandbox() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::env::var_os("FN1_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools")
        });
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
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1/search-node-oracle.json"
    ))
    .unwrap();
    let mut m = fixture["workspace"].clone();
    m["id"] = json!("cws_fixture");
    m["rootDir"] = json!(root);
    m["createdAt"] = json!(ctx.now);
    m["updatedAt"] = json!(ctx.now);
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    std::fs::write(
        root.join(".creator/workspace.json"),
        serde_json::to_vec_pretty(&m).unwrap(),
    )
    .unwrap();
    (dir, ctx, m)
}

fn result(answer: &Value) -> &Value {
    if answer["result"].is_object() {
        &answer["result"]
    } else {
        answer
    }
}

#[test]
fn a_confirmation_cannot_follow_an_external_switch_at_the_same_commit() {
    let (_dir, ctx, m) = sandbox();
    let project = ctx.root(&m).unwrap();
    let run = |args: &[&str]| git::run(&project, args).unwrap();
    run(&["init", "--initial-branch", "main"]);
    run(&["config", "user.name", "Fixture"]);
    run(&["config", "user.email", "fixture@example.test"]);
    run(&["commit", "--allow-empty", "-m", "start"]);
    std::fs::write(project.join("note.txt"), "staged\n").unwrap();
    run(&["add", "note.txt"]);
    let a = git::status(&project).unwrap();
    run(&["checkout", "-b", "second"]);
    let b = git::status(&project).unwrap();
    assert_eq!(a["headSha"], b["headSha"]);
    assert_eq!(a["staged"], b["staged"]);
    let post = |body: &Value| git::handle(&ctx, &m, "POST", "git", &Default::default(), body);
    let mut action = json!({"surface":"activity_git","action":"commit","message":"reviewed",
        "expectedRepositoryRoot":a["repositoryRoot"],"expectedBranch":a["branch"],
        "expectedHeadSha":a["headSha"],"confirmDefaultBranch":true});
    assert_eq!(post(&action).unwrap_err().code, "status_stale");
    let changes = json!({"action":"commit","message":"reviewed","paths":["note.txt"],
        "statusToken":a["statusToken"],"expectedRepositoryRoot":a["repositoryRoot"]});
    assert_eq!(post(&changes).unwrap_err().code, "status_stale");
    action["expectedBranch"] = b["branch"].clone();
    action["expectedHeadSha"] = Value::Null;
    assert_eq!(post(&action).unwrap_err().code, "status_stale");
    assert_eq!(run(&["rev-parse", "HEAD"]).trim(), a["headSha"].as_str().unwrap());
    assert_eq!(run(&["diff", "--cached", "--name-only"]).trim(), "note.txt");
    action["expectedHeadSha"] = b["headSha"].clone();
    let answer = post(&action).unwrap();
    assert_eq!(result(&answer)["ok"], true, "{answer}");
    assert_eq!(result(&answer)["state"]["agentCopyReadOnly"], false);
    assert_eq!(run(&["log", "-1", "--format=%s"]).trim(), "reviewed");
}

#[test]
fn a_confirmation_for_a_missing_copy_cannot_stage_the_same_path_in_the_project() {
    let (_dir, ctx, m) = sandbox();
    let project = ctx.root(&m).unwrap();
    git::run(&project, &["init", "--initial-branch", "main"]).unwrap();
    std::fs::write(project.join("note.txt"), "keep unstaged\n").unwrap();
    // The conversation no longer owns a checkout. A fresh token for the fallback
    // must not be enough to apply the confirmation made in the former copy.
    let current = git::scope_to_agent_copy(&ctx, m, Some("removed-copy"));
    let status = git::status(&project).unwrap();
    let old = project.join("removed-copy");
    let post = |body: &Value| git::handle(&ctx, &current, "POST", "git", &Default::default(), body);
    let stage = json!({"action":"stage","paths":["note.txt"],"statusToken":status["statusToken"]});
    for mut action in [stage.clone(), json!({"surface":"activity_git","action":"create_branch","branch":"unwanted"})] {
        action["expectedRepositoryRoot"] = json!(old);
        assert_eq!(post(&action).unwrap_err().code, "status_stale");
        action["expectedRepositoryRoot"] = Value::Null;
        assert_eq!(post(&action).unwrap_err().code, "status_stale");
    }
    assert!(git::run(&project, &["ls-files", "--cached", "note.txt"]).unwrap().is_empty());
    let mut correct = stage;
    correct["expectedRepositoryRoot"] = status["repositoryRoot"].clone();
    let answer = post(&correct).unwrap();
    assert_eq!(answer["changes"]["agentCopyReadOnly"], false);
    assert_eq!(git::run(&project, &["ls-files", "--cached", "note.txt"]).unwrap().trim(), "note.txt");
}

#[test]
fn n10_g3b_01_new_worktree_outside_repo() {
    let (_dir, ctx, m) = sandbox();
    let project = ctx.root(&m).unwrap();
    let repo = project.join("Creator");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("file.txt"), "original\n").unwrap();
    git::run(&repo, &["add", "file.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let request = json!({"action":"worktree-create","branch":"projects/worker-g3b","createBranch":true,"startPoint":"HEAD"});
    let answer =
        git::handle_owned_worktree_in(&ctx, &m, &repo, "conversation-g3b", &request).unwrap();
    let made = result(&answer);
    assert_eq!(made["ok"], true, "{answer}");
    let path = PathBuf::from(made["worktreePath"].as_str().unwrap());
    assert_eq!(path, git::owned_worktree_path(&ctx, &m, "conversation-g3b"));
    assert!(path.starts_with(ctx.profile_dir.join("worktrees")));
    assert!(!path.starts_with(&repo));
    assert!(git::registered_worktree(&repo, &path));
    assert!(git::run(&repo, &["status", "--porcelain"])
        .unwrap()
        .trim()
        .is_empty());
    std::fs::write(path.join("file.txt"), "kept work\n").unwrap();
    let refusal = git::handle_owned_worktree_in(
        &ctx,
        &m,
        &repo,
        "conversation-g3b",
        &json!({"action":"worktree-remove","worktreePath":path,"originalBranch":"main"}),
    )
    .unwrap();
    assert_eq!(result(&refusal)["ok"], false);
    assert_eq!(
        std::fs::read_to_string(path.join("file.txt")).unwrap(),
        "kept work\n"
    );
    assert!(git::handle_owned_worktree_in(
        &ctx,
        &m,
        &repo,
        "another-conversation",
        &json!({"action":"worktree-remove","worktreePath":path,"originalBranch":"main"})
    )
    .is_err());
}

#[test]
fn n10_g3b_review_owned_copy_uses_the_native_global_lfs_filter() {
    let (_dir, ctx, m) = sandbox();
    let repo = ctx.root(&m).unwrap().join("lfs source");
    std::fs::create_dir_all(&repo).unwrap();
    let config = ctx.profile_dir.join("private-gitconfig");
    std::fs::create_dir_all(&ctx.profile_dir).unwrap();
    std::fs::write(&config,"[filter \"lfs\"]\nclean = git-lfs clean -- %f\nsmudge = git-lfs smudge -- %f\nprocess = git-lfs filter-process\nrequired = true\n").unwrap();
    let native = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .current_dir(&repo)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", &config)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "Never")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "native Git fixture {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    };
    native(&["lfs", "version"]);
    native(&["init", "--initial-branch", "main"]);
    native(&["config", "user.name", "Fixture"]);
    native(&["config", "user.email", "fixture@example.test"]);
    std::fs::write(
        repo.join(".gitattributes"),
        "payload.dat filter=lfs diff=lfs merge=lfs -text\n",
    )
    .unwrap();
    let contents = "actual large-file content for the native checkout probe\n";
    std::fs::write(repo.join("payload.dat"), contents).unwrap();
    native(&["add", ".gitattributes", "payload.dat"]);
    native(&["commit", "-m", "lfs fixture"]);
    assert!(native(&["show", "HEAD:payload.dat"])
        .starts_with("version https://git-lfs.github.com/spec/v1"));
    struct Restore(Option<std::ffi::OsString>);
    impl Drop for Restore {
        fn drop(&mut self) {
            unsafe {
                match &self.0 {
                    Some(value) => std::env::set_var("GIT_CONFIG_GLOBAL", value),
                    None => std::env::remove_var("GIT_CONFIG_GLOBAL"),
                }
            }
        }
    }
    let _restore = Restore(std::env::var_os("GIT_CONFIG_GLOBAL"));
    unsafe { std::env::set_var("GIT_CONFIG_GLOBAL", &config) }
    let answer=git::handle_owned_worktree_in(&ctx,&m,&repo,"lfs-agent",&json!({"action":"worktree-create","branch":"projects/worker-lfs","createBranch":true,"startPoint":"HEAD"})).unwrap();
    assert_eq!(result(&answer)["ok"], true, "{answer}");
    let path = PathBuf::from(result(&answer)["worktreePath"].as_str().unwrap());
    assert_eq!(
        std::fs::read_to_string(path.join("payload.dat")).unwrap(),
        contents,
        "installed Git LFS must materialize the real content, not leave a pointer without notice"
    );
}

#[test]
fn n10_g3b_review_native_hook_failure_keeps_copy_branch_and_output() {
    let (_dir, ctx, m) = sandbox();
    let repo = ctx.root(&m).unwrap().join("hook source");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("file.txt"), "native contents\n").unwrap();
    git::run(&repo, &["add", "file.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let hooks = repo.join("private hooks");
    std::fs::create_dir(&hooks).unwrap();
    let hook = hooks.join("post-checkout");
    std::fs::write(
        &hook,
        "#!/bin/sh\nprintf hook-refused >&2\nprintf work-from-hook > hook-work.txt\nexit 23\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    git::run(
        &repo,
        &["config", "core.hooksPath", &native_git_path(&hooks)],
    )
    .unwrap();
    let answer=git::handle_owned_worktree_in(&ctx,&m,&repo,"hook-agent",&json!({"action":"worktree-create","branch":"projects/worker-hook","createBranch":true,"startPoint":"HEAD"})).unwrap();
    assert_eq!(
        result(&answer)["ok"],
        false,
        "native checkout hook was skipped: {answer}"
    );
    assert!(
        result(&answer)["message"]
            .as_str()
            .unwrap()
            .contains("hook-refused"),
        "native hook failure: {answer}"
    );
    let path = git::owned_worktree_path(&ctx, &m, "hook-agent");
    assert_eq!(
        std::fs::read_to_string(path.join("hook-work.txt")).unwrap(),
        "work-from-hook"
    );
    assert!(git::run(
        &repo,
        &["rev-parse", "--verify", "refs/heads/projects/worker-hook"]
    )
    .is_ok());
    assert!(git::registered_worktree(&repo, &path));
}

/// Sol W14 follow-up C1: removing a copy takes with it only the branch the
/// app saw it created with. A copy that moved to another branch (even one
/// named like the app's, even merged) leaves that branch; an older receipt
/// with no recorded branch leaves every branch.
#[test]
fn n10_g3b_c1_a_removed_copy_takes_only_the_branch_it_was_created_with() {
    use codevalanche_projects::git::branch_created_with_copy as retire;
    assert_eq!(retire(Some("projects/worker-a"), Some("projects/worker-a")), Some("projects/worker-a"));
    assert_eq!(retire(Some("projects/worker-a"), Some("projects/worker-b")), None, "another conversation's branch stays");
    assert_eq!(retire(None, Some("projects/worker-a")), None, "no proof of creation: kept");
    assert_eq!(retire(Some("projects/worker-a"), None), None, "detached or unreadable: kept");
    // A configured prefix or a collision suffix: the observed name counts, not the pattern.
    assert_eq!(retire(Some("team/projects/worker-a-2"), Some("team/projects/worker-a-2")), Some("team/projects/worker-a-2"));
}

/// Final gate (cloud 2/4): a folder inside a directory whose `.git` points to
/// a Git folder that is gone (a deleted worktree's leftover). Native
/// `git init` works there; the app's configuration read must not refuse it.
#[test]
fn n10_g3b_init_inside_a_folder_with_a_broken_git_pointer_works_as_native() {
    let outer = tempfile::tempdir().unwrap();
    std::fs::write(outer.path().join(".git"), format!("gitdir: {}\n", outer.path().join("gone/.git/worktrees/x").display())).unwrap();
    let native = outer.path().join("native");
    let app = outer.path().join("app");
    std::fs::create_dir_all(&native).unwrap();
    std::fs::create_dir_all(&app).unwrap();
    let status = std::process::Command::new("git").current_dir(&native).args(["init", "-q", "--initial-branch", "main"]).status().unwrap();
    assert!(status.success(), "fixture: native git init works there");
    git::run(&app, &["init", "--initial-branch", "main"]).expect("the app's git init works where native git init does");
    assert!(app.join(".git").is_dir());
    git::run(&app, &["config", "user.name", "Fixture"]).expect("and the new repository is used from then on");
}

/// SOL-24n 0010 (drum-13 on 1.1.74.11): in a project folder that is not a Git
/// repository, an agent working in its own copy showed Activity on the project
/// folder ("not a Git repository yet", Initialize Git) and none of its changes.
/// Scoped by the agent's conversation, Git reads and acts in that copy; the
/// project's own setup (git init, new copies) is refused from there; a
/// conversation without a copy keeps the project folder.
#[test]
fn sol_24n_an_agents_conversation_reads_git_in_its_own_copy() {
    let (_dir, ctx, m) = sandbox();
    let project = ctx.root(&m).unwrap();
    let repo = project.join("repo-a");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("file.txt"), "original\n").unwrap();
    git::run(&repo, &["add", "file.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let request = json!({"action":"worktree-create","branch":"projects/agent-copy","createBranch":true,"startPoint":"HEAD"});
    let made = git::handle_owned_worktree_in(&ctx, &m, &repo, "agent-conversation", &request).unwrap();
    assert_eq!(result(&made)["ok"], true, "{made}");
    let copy = git::owned_worktree_path(&ctx, &m, "agent-conversation");
    std::fs::write(copy.join("file.txt"), "changed by the agent\n").unwrap();
    let view = |m: &Value, name: &str| {
        git::handle(&ctx, m, "GET", "git", &std::collections::BTreeMap::from([("view".to_owned(), name.to_owned())]), &Value::Null).unwrap()
    };

    let unscoped = view(&m, "activity-git");
    assert_eq!(unscoped["state"]["agentCopyReadOnly"], false);
    assert_eq!(unscoped["state"]["initialized"], false, "the project folder itself is not a repository: {unscoped}");

    let scoped = git::scope_to_agent_copy(&ctx, m.clone(), Some("agent-conversation"));
    assert!(git::scoped_to_agent_copy(&scoped));
    assert_eq!(ctx.root(&scoped).unwrap(), copy.canonicalize().unwrap());
    let state = view(&scoped, "activity-git");
    assert_eq!(state["state"]["agentCopyReadOnly"], true);
    assert_eq!(state["state"]["initialized"], true, "{state}");
    assert_eq!(state["state"]["currentBranch"], "projects/agent-copy", "{state}");
    let changes = view(&scoped, "changes");
    assert_eq!(changes["changes"]["agentCopyReadOnly"], true);
    assert!(changes["changes"].to_string().contains("file.txt"), "the agent's change is visible: {changes}");
    // The project folder's own setup is never done from the agent's copy.
    for body in [json!({"surface":"activity_git","action":"init","defaultBranch":"main"}), json!({"action":"worktree-create","branch":"x","createBranch":true,"startPoint":"HEAD"})] {
        let refused = git::handle(&ctx, &scoped, "POST", "git", &Default::default(), &body).unwrap_err();
        assert_eq!(refused.code, "agent_copy_scope_refused", "{body}");
    }
    // A conversation with no copy (or one already removed) keeps the project folder.
    let other = git::scope_to_agent_copy(&ctx, m.clone(), Some("another-conversation"));
    assert!(!git::scoped_to_agent_copy(&other));
    assert_eq!(ctx.root(&other).unwrap(), project);
}

/// Z2 (3 Dec 2026): a copy with a file another program holds open is left
/// whole and registered, with a plain reason; before, Git deleted what it
/// could and dropped the registration, leaving a half copy behind.
#[cfg(windows)]
#[test]
fn z2_3d_a_copy_in_use_is_left_whole_and_removed_once_free() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_dir, ctx, m) = sandbox();
    let repo = ctx.root(&m).unwrap().join("Creator");
    std::fs::create_dir_all(repo.join("a/b")).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    for name in ["one", "two", "three"] {
        std::fs::write(repo.join("a/b").join(format!("{name}.txt")), name).unwrap();
    }
    git::run(&repo, &["add", "."]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let made = git::handle_owned_worktree_in(&ctx, &m, &repo, "conversation-z2",
        &json!({"action":"worktree-create","branch":"projects/worker-z2","createBranch":true,"startPoint":"HEAD"})).unwrap();
    let path = PathBuf::from(result(&made)["worktreePath"].as_str().unwrap());
    let remove = json!({"action":"worktree-remove","worktreePath":path,"originalBranch":"main"});
    // An editor or a virus scanner: reads, shares reading only.
    let held = std::fs::OpenOptions::new().read(true).share_mode(1).open(path.join("a/b/two.txt")).unwrap();
    let answer = git::handle_owned_worktree_in(&ctx, &m, &repo, "conversation-z2", &remove).unwrap();
    let refused = result(&answer).clone();
    let registered = git::registered_worktree(&repo, &path);
    let files = ["one", "two", "three"].iter().filter(|n| path.join("a/b").join(format!("{n}.txt")).exists()).count();
    drop(held);
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["reason"], "worktree_in_use", "{refused}");
    assert!(registered, "the copy in use kept its Git registration");
    assert_eq!(files, 3, "every file of the copy in use is still there");
    let parent = path.parent().unwrap();
    assert!(std::fs::read_dir(parent).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().starts_with(".checkout-in-use-")));
    let answer = git::handle_owned_worktree_in(&ctx, &m, &repo, "conversation-z2", &remove).unwrap();
    assert_eq!(result(&answer)["ok"], true, "{answer}");
    assert!(!path.exists());
}

/// Z2 (3 Dec 2026): files a removal could not finish (Git file and
/// registration gone) no longer block the conversation's copy: they are
/// kept aside and a fresh copy is made on the same branch.
#[test]
fn z2_3d_leftover_of_an_unfinished_removal_is_kept_aside_and_the_copy_made_again() {
    let (_dir, ctx, m) = sandbox();
    let repo = ctx.root(&m).unwrap().join("Creator");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("file.txt"), "original\n").unwrap();
    git::run(&repo, &["add", "file.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let create = json!({"action":"worktree-create","branch":"projects/worker-z2b","createBranch":true,"startPoint":"HEAD","reuseOwn":true});
    let made = git::handle_owned_worktree_in(&ctx, &m, &repo, "conversation-z2b", &create).unwrap();
    assert_eq!(result(&made)["ok"], true, "{made}");
    let path = PathBuf::from(result(&made)["worktreePath"].as_str().unwrap());
    // What Git leaves when one file was held open during removal.
    std::fs::write(path.join("notes.txt"), "kept\n").unwrap();
    std::fs::remove_file(path.join(".git")).unwrap();
    git::run(&repo, &["worktree", "prune"]).unwrap();
    assert!(!git::registered_worktree(&repo, &path));
    let again = git::handle_owned_worktree_in(&ctx, &m, &repo, "conversation-z2b", &create).unwrap();
    let again = result(&again);
    assert_eq!(again["ok"], true, "{again}");
    assert!(git::registered_worktree(&repo, &path));
    assert_eq!(std::fs::read_to_string(path.join("file.txt")).unwrap().trim(), "original");
    let kept = PathBuf::from(again["leftoverMovedTo"].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(kept.join("notes.txt")).unwrap(), "kept\n");
    assert!(kept.starts_with(path.parent().unwrap().join(".resturi")) || kept.to_string_lossy().contains(".resturi"));
}

/// The app closed while Git was making an agent's copy: every later start of
/// that agent was refused ("The captured source was interrupted"), for good.
#[test]
fn a_copy_cut_while_git_made_it_is_kept_aside_and_made_again() {
    let (_dir, ctx, m) = sandbox();
    let repo = ctx.root(&m).unwrap().join("Creator");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("first.txt"), "first\n").unwrap();
    std::fs::write(repo.join("second.txt"), "second\n").unwrap();
    git::run(&repo, &["add", "."]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let head = git::run(&repo, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();
    for (conversation, pointer_written) in [("cut-late", true), ("cut-early", false)] {
        let branch = format!("projects/worker-{conversation}");
        let create = json!({"action":"worktree-create","branch":branch,"createBranch":true,"startPoint":"HEAD","reuseOwn":true});
        let made = git::handle_owned_worktree_in(&ctx, &m, &repo, conversation, &create).unwrap();
        assert_eq!(result(&made)["ok"], true, "{made}");
        let path = PathBuf::from(result(&made)["worktreePath"].as_str().unwrap());
        // What a crash inside `git worktree add` leaves: Git's lock, half of
        // the files, and the app's receipt still open.
        let admin = git::run(&path, &["rev-parse", "--absolute-git-dir"]).unwrap();
        std::fs::write(PathBuf::from(admin.trim()).join("locked"), "initializing").unwrap();
        std::fs::remove_file(path.join("second.txt")).unwrap();
        if !pointer_written {
            std::fs::remove_file(path.join(".git")).unwrap();
        }
        let receipt = path.with_file_name(format!(".{}.source.json", path.file_name().unwrap().to_string_lossy()));
        std::fs::write(&receipt, json!({"phase":"pending","branch":{"name":branch,"commit":head}}).to_string()).unwrap();

        let again = git::handle_owned_worktree_in(&ctx, &m, &repo, conversation, &create).unwrap();
        let again = result(&again);
        assert_eq!(again["ok"], true, "{conversation}: {again}");
        assert_eq!(again["reusedExisting"], false);
        assert_eq!(std::fs::read_to_string(path.join("second.txt")).unwrap().trim(), "second");
        assert_eq!(git::run(&path, &["branch", "--show-current"]).unwrap().trim(), branch);
        assert_eq!(git::run(&path, &["status", "--porcelain"]).unwrap(), "");
        let kept = PathBuf::from(again["leftoverMovedTo"].as_str().unwrap());
        assert_eq!(std::fs::read_to_string(kept.join("first.txt")).unwrap().trim(), "first");
    }
}

/// A receipt the version before left open names no branch: the copy is then
/// made again on the branch that stayed, and must not be taken for a cut one
/// on every later start, with the agent's work in it.
#[test]
fn a_copy_made_again_on_its_kept_branch_is_not_set_aside_at_the_next_start() {
    let (_dir, ctx, m) = sandbox();
    let repo = ctx.root(&m).unwrap().join("Creator");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("first.txt"), "first\n").unwrap();
    git::run(&repo, &["add", "."]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let create = json!({"action":"worktree-create","branch":"projects/worker-old","createBranch":true,"startPoint":"HEAD","reuseOwn":true});
    let made = git::handle_owned_worktree_in(&ctx, &m, &repo, "old", &create).unwrap();
    let path = PathBuf::from(result(&made)["worktreePath"].as_str().unwrap());
    let receipt = path.with_file_name(format!(".{}.source.json", path.file_name().unwrap().to_string_lossy()));
    std::fs::write(&receipt, r#"{"phase":"pending"}"#).unwrap();

    let again = git::handle_owned_worktree_in(&ctx, &m, &repo, "old", &create).unwrap();
    assert_eq!(result(&again)["ok"], true, "{again}");
    // The agent works in the copy it was given.
    std::fs::write(path.join("work.txt"), "unsaved\n").unwrap();
    let next = git::handle_owned_worktree_in(&ctx, &m, &repo, "old", &create).unwrap();
    assert_eq!(result(&next)["ok"], true, "{next}");
    assert_eq!(result(&next)["reusedExisting"], true, "{next}");
    assert_eq!(std::fs::read_to_string(path.join("work.txt")).unwrap(), "unsaved\n");
}
