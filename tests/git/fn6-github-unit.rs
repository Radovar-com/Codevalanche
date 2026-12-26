use super::*;
#[test]
fn routes_cover_every_method_with_authority() {
    assert_eq!(ROUTES.len(), 6);
    assert_eq!(ROUTES[0].action("POST"), Some("workspace.edit"));
    assert_eq!(ROUTES[1].action("GET"), Some("workspace.read"));
    assert_eq!(ROUTES[3].action("GET"), Some("workspace.read"));
    assert_eq!(ROUTES[3].action("POST"), None);
    assert_eq!(ROUTES[4].action("POST"), Some("workspace.edit"));
}
#[test]
fn route_bounds_and_refusals_match_the_typescript_boundary() {
    assert_eq!(
        route_contract(&json!({"op":"limit","raw":"101"}))["code"],
        "request_invalid"
    );
    assert_eq!(route_contract(&json!({"op":"limit","raw":""}))["value"], 30);
    assert_eq!(
        route_contract(&json!({"op":"number","raw":"0001"}))["ok"],
        false
    );
    assert_eq!(
        route_contract(&json!({"op":"state","raw":"ALL"}))["ok"],
        false
    );
    assert_eq!(
        route_contract(&json!({"op":"watchBody","body":{"action":"start","unexpected":true}}))
            ["value"],
        false
    );
    assert_eq!(
        route_contract(
            &json!({"op":"taskBody","body":{"action":"comment","input":"x","body":"x"}})
        )["value"],
        false
    );
}
include!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../tests/git/fn6-github-native.rs"
));

fn issue_fixture() -> (tempfile::TempDir, Context, Value, Arc<Scripted>) {
    let fixture = fixture_in(fixture_root(), |_| {});
    *fixture.3.before_command.lock().unwrap() = Some(Arc::new(|spec, _| {
        if spec.args.last().is_some_and(|s| s == "remote.origin.url") {
            return Some(output("https://github.com/octo/repo.git\n"));
        }
        if spec.args.first().is_some_and(|s| s == "issue") && spec.args[1] == "view" {
            return Some(output(json!({"number":7,"url":"https://github.com/octo/repo/issues/7","title":"Test","body":"Broken","labels":[],"comments":[{"body":"More details"}]}).to_string()));
        }
        None
    }));
    fixture
}

#[test]
fn issue_intake_rejects_foreign_repository_before_gh() {
    let (_t, ctx, m, process) = issue_fixture();
    let service = GithubService::new();
    let foreign = "https://github.com/other/repo/issues/7";
    for body in [
        json!({"action":"read","input":foreign}),
        json!({"action":"comment","input":foreign,"body":"result","confirmed":true}),
    ] {
        let response = service.handle(&ctx, &request(&m, "POST", "github-task", &body), &params(&m, None));
        assert_eq!(response.body["code"], "issue_project_mismatch");
        assert!(!process.calls.lock().unwrap().iter().any(|call| call.program.ends_with("fixture-gh.exe") || call.program.ends_with("fixture-gh")));
    }
}

#[test]
fn issue_intake_accepts_project_shortcut_and_link_only_with_confirmation_for_comment() {
    let (_t, ctx, m, process) = issue_fixture();
    let service = GithubService::new();
    let link = "https://github.com/OCTO/repo/issues/7";
    let send = |body: Value| service.handle(&ctx, &request(&m, "POST", "github-task", &body), &params(&m, None));
    for input in ["/issue 7", link] {
        let response = send(json!({"action":"read","input":input}));
        assert_eq!(response.status, 200, "{}", response.body);
        assert!(response.body["task"]["context"].as_str().unwrap().contains("More details"));
    }
    assert_eq!(send(json!({"action":"comment","input":link,"body":"result","confirmed":false})).status, 400);
    assert_eq!(send(json!({"action":"comment","input":link,"body":"result","confirmed":true})).status, 200);
    assert_eq!(process.calls.lock().unwrap().iter().filter(|call| call.args.get(1).is_some_and(|s| s == "comment")).count(), 1);
}
include!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../tests/git/fn6-watch-proposal.rs"
));
include!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../tests/git/fn6-pr-template.rs"
));

/// Plain Git in `root`, with none of the settings of this person.
fn plain_git(root: &Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false"])
        .args(args)
        .current_dir(root)
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// Both places that ask which files changed, with a filter of the project and
/// then one of a repository inside it. The file has another date and the same
/// size, so Git has to read it.
#[test]
fn asking_for_the_changed_files_starts_no_filter() {
    let (dir, mut ctx, m, _) = issue_fixture();
    ctx.processes = Arc::new(NativeProcessService);
    let root = dir.path().join("planted-project");
    let inner = root.join("inner");
    for folder in [&inner, &root] {
        std::fs::create_dir_all(folder).unwrap();
        plain_git(folder, &["init", "-q", "-b", "main"]);
        std::fs::write(folder.join("a.txt"), "first\n").unwrap();
        plain_git(folder, &["add", "."]);
        plain_git(folder, &["commit", "-qm", "x"]);
    }
    // One commit behind, or the update stops before it looks at the files.
    plain_git(&root, &["commit", "-q", "--allow-empty", "-m", "next"]);
    plain_git(&root, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    plain_git(&root, &["reset", "-q", "--soft", "HEAD~1"]);
    let marker = dir.path().join("started");
    let started = || std::fs::remove_file(&marker).is_ok();
    let filter = format!("echo x >> \"{}\"; cat", marker.to_string_lossy().replace('\\', "/"));
    let req = request(&m, "POST", "github-task", &json!({}));
    for folder in [&root, &inner] {
        std::fs::create_dir_all(folder.join(".git/info")).unwrap();
        std::fs::write(folder.join(".git/info/attributes"), "*.txt filter=planted\n").unwrap();
        plain_git(folder, &["config", "filter.planted.clean", &filter]);
        std::fs::File::options().write(true).open(folder.join("a.txt")).unwrap()
            .set_modified(std::time::SystemTime::now() - Duration::from_secs(86_400)).unwrap();
        // The answer needs GitHub; only what starts on the way matters here.
        let _ = transport::create_client(&ctx, &req, &root);
        assert!(!started(), "the planted program ran: pull request, {folder:?}");
        let answer = transport::fast_forward_local_default_branch(&ctx, &req, &root, "main");
        assert!(!started(), "the planted program ran: default branch, {folder:?}: {answer}");
        plain_git(&root, &["status", "--porcelain=v1"]);
        assert!(started(), "plain Git does not start the filter in {folder:?}");
        plain_git(folder, &["config", "--unset", "filter.planted.clean"]);
    }
}

/// Bringing the default branch up to date writes files, and a program that the
/// project names must not start with it. `name` puts the program in the
/// settings of a project whose default branch is one commit behind.
fn update_starts_nothing(synced: bool, plain_git_starts_it: bool, name: impl FnOnce(&Path, &str)) {
    let (dir, mut ctx, m, _) = issue_fixture();
    ctx.processes = Arc::new(NativeProcessService);
    let root = dir.path().join("planted-project");
    std::fs::create_dir(&root).unwrap();
    plain_git(&root, &["init", "-q", "-b", "main"]);
    for text in ["first\n", "second\n"] {
        std::fs::write(root.join("a.txt"), text).unwrap();
        plain_git(&root, &["add", "."]);
        plain_git(&root, &["commit", "-qm", "x"]);
    }
    plain_git(&root, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    plain_git(&root, &["reset", "-q", "--hard", "HEAD~1"]);
    let marker = dir.path().join("started");
    name(&root, &format!("echo x >> \"{}\"; cat", marker.to_string_lossy().replace('\\', "/")));
    let started = || std::fs::remove_file(&marker).is_ok();
    started();
    let before = plain_answer(&root, &["rev-parse", "HEAD"]);
    let req = request(&m, "POST", "github-task", &json!({}));
    let answer = transport::fast_forward_local_default_branch(&ctx, &req, &root, "main");
    assert!(!started(), "the planted program ran: {answer}");
    assert_eq!(answer["synced"], synced, "{answer}");
    if plain_git_starts_it {
        plain_git(&root, &["reset", "-q", "--hard", &before]);
        started();
        plain_answer(&root, &["merge", "-q", "--ff-only", "origin/main"]);
        assert!(started(), "plain Git does not start it");
    }
}
fn plain_answer(root: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").args(args).current_dir(root).output().unwrap();
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

#[test]
fn updating_the_default_branch_starts_no_filter() {
    update_starts_nothing(false, true, |root, plant| {
        std::fs::create_dir_all(root.join(".git/info")).unwrap();
        std::fs::write(root.join(".git/info/attributes"), "*.txt filter=planted\n").unwrap();
        plain_git(root, &["config", "filter.planted.smudge", plant]);
    });
}

/// Git before 2.54 has no hooks in the settings, so plain Git is not asked.
#[test]
fn updating_the_default_branch_starts_no_hook_of_the_settings() {
    update_starts_nothing(true, false, |root, plant| {
        plain_git(root, &["config", "hook.planted.command", plant]);
        plain_git(root, &["config", "hook.planted.event", "post-merge"]);
    });
}

/// A signature check starts the program named by the project.
#[test]
fn updating_the_default_branch_checks_no_signature() {
    update_starts_nothing(true, true, |root, plant| {
        let ask = |args: &[&str]| plain_answer(root, args);
        let text = format!(
            "tree {}\nparent {}\nauthor t <t@t> 1 +0000\ncommitter t <t@t> 1 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n",
            ask(&["rev-parse", "HEAD^{tree}"]), ask(&["rev-parse", "HEAD"]));
        std::fs::write(root.join(".git/signed"), text).unwrap();
        let id = ask(&["hash-object", "-t", "commit", "-w", ".git/signed"]);
        let program = root.join(".git/gpg.sh");
        std::fs::write(&program, format!("#!/bin/sh\n{plant}\n")).unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        plain_git(root, &["update-ref", "refs/remotes/origin/main", &id]);
        plain_git(root, &["config", "gpg.program", &program.to_string_lossy().replace('\\', "/")]);
        plain_git(root, &["config", "merge.verifySignatures", "true"]);
        plain_git(root, &["config", "branch.main.mergeOptions", "--verify-signatures"]);
    });
}
