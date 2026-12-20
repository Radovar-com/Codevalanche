//! Real local Git proofs for the Changes and Commit & PR routes after an agent publishes a page.
use codevalanche_projects::{git, pages, registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::Path, process::Command};

fn raw(root: &Path, args: &[&str]) -> String {
    let mut command = Command::new("git");
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
        {
            command.env_remove(key);
        }
    }
    let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let output = command
        .current_dir(root)
        .env("GIT_CONFIG_GLOBAL", null)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn check(agent_copy: bool) {
    let temp = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("registry"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-26T20:00:00.000Z".into(),
        authorization: None,
    };
    fs::create_dir_all(&ctx.home_dir).unwrap();
    let made = registry::handle(
        &ctx,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Page repository"}),
    )
    .unwrap();
    let manifest = &made["workspace"];
    let project_id = manifest["id"].as_str().unwrap();
    let project = ctx.root(manifest).unwrap();
    assert_eq!(
        project,
        ctx.workspace_dir(project_id)
            .unwrap()
            .canonicalize()
            .unwrap()
    );
    raw(&project, &["init", "-q"]);
    raw(&project, &["config", "user.name", "Page fixture"]);
    raw(&project, &["config", "user.email", "pages@example.invalid"]);
    let local_exclude = project.join(".git/info/exclude");
    if local_exclude.exists() {
        fs::rename(&local_exclude, temp.path().join("previous-git-exclude")).unwrap();
    }
    assert!(!local_exclude.exists());
    fs::write(project.join("report.html"), "<title>Weekly report</title>").unwrap();
    fs::write(project.join(".creator/team-settings"), "shared\n").unwrap();
    raw(&project, &["add", "-f", "--", ".creator"]);
    raw(&project, &["add", "-A"]);
    raw(
        &project,
        &["commit", "-qm", "Input and tracked project metadata"],
    );
    let conversation = "page-worker";
    if agent_copy {
        let worker = git::owned_worktree_path(&ctx, manifest, conversation);
        fs::create_dir_all(worker.parent().unwrap()).unwrap();
        raw(
            &project,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "page-worker",
                worker.to_str().unwrap(),
            ],
        );
    }
    let scoped =
        git::scope_to_agent_copy(&ctx, manifest.clone(), agent_copy.then_some(conversation));
    assert_eq!(git::scoped_to_agent_copy(&scoped), agent_copy);
    let root = ctx.root(&scoped).unwrap();
    let receipt = pages::publish(
        &ctx,
        project_id,
        conversation,
        "model",
        "run",
        "call",
        &root,
        json!({"title":"Weekly report","path":"report.html"})
            .as_object()
            .unwrap(),
    )
    .unwrap();
    let id = receipt["page_id"].as_str().unwrap();
    assert_eq!(
        pages::read(&ctx, project_id, id).unwrap(),
        "<title>Weekly report</title>"
    );
    let private = project.join(".creator/pagini");
    assert!(
        private.join(id).is_dir(),
        "the registry directory must actually contain the page"
    );
    for checked in [&project, &root] {
        assert!(
            !raw(checked, &["status", "--porcelain", "--untracked-files=all"])
                .contains(".creator/pagini"),
            "even Git outside the app ignores the stored page by default"
        );
    }
    // Loss of the store-local ignore must not alter what the application's own Git operations stage.
    fs::rename(private.join(".gitignore"), temp.path().join("original-page-ignore")).unwrap();
    // In a worker, the original project's store lives outside this checkout. Also exercise a
    // reserved directory physically present here, as can happen in a copied old checkout.
    let local_private = root.join(".creator/pagini");
    fs::create_dir_all(&local_private).unwrap();
    fs::write(local_private.join("sample-private"), "private bytes").unwrap();
    fs::write(root.join("intended.txt"), "for review").unwrap();
    let query = BTreeMap::from([("view".into(), "changes".into())]);
    let changes =
        || git::handle(&ctx, &scoped, "GET", "", &query, &Value::Null).unwrap()["changes"].clone();
    let action = |body: Value| git::handle(&ctx, &scoped, "POST", "", &BTreeMap::new(), &body);
    let initial = changes();
    assert!(initial["untracked"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["path"] == "intended.txt"));
    assert!(!initial.to_string().contains(".creator/pagini"));
    assert!(!git::status(&project)
        .unwrap()
        .to_string()
        .contains(".creator/pagini"));
    let paths: Vec<&Value> = ["unstaged", "untracked"]
        .iter()
        .flat_map(|group| initial[*group].as_array().unwrap())
        .map(|entry| &entry["path"])
        .collect();
    let stage =
        action(json!({"action":"stage","paths":paths,"statusToken":initial["statusToken"]}))
            .unwrap();
    assert_eq!(
        raw(&root, &["diff", "--cached", "--name-only"]).trim(),
        "intended.txt"
    );
    let committed = action(json!({"action":"commit","message":"Intended change","statusToken":stage["changes"]["statusToken"]})).unwrap();
    assert_eq!(
        committed["commit"]["committedPaths"],
        json!(["intended.txt"])
    );
    assert_eq!(raw(&root, &["show", "HEAD:intended.txt"]), "for review");
    assert!(raw(
        &root,
        &[
            "ls-tree",
            "-r",
            "--name-only",
            "HEAD",
            "--",
            ".creator/pagini"
        ]
    )
    .is_empty());
    assert_eq!(
        raw(&root, &["show", "HEAD:.creator/team-settings"]),
        "shared\n"
    );
    // The alternate Activity commit stages the whole workspace and uses the same private boundary.
    fs::write(root.join("activity.txt"), "second change").unwrap();
    let activity = action(json!({"surface":"activity_git","action":"commit","confirmDefaultBranch":true,"message":"Activity change"})).unwrap();
    assert_eq!(activity["ok"], true, "{activity}");
    assert_eq!(
        raw(
            &root,
            &["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]
        )
        .trim(),
        "activity.txt"
    );
    // An already-contaminated index is refused without touching HEAD or the person's staged bytes.
    fs::write(root.join("staged.txt"), "waiting").unwrap();
    raw(
        &root,
        &[
            "add",
            "-f",
            "--",
            ".creator/pagini/sample-private",
            "staged.txt",
        ],
    );
    let head = raw(&root, &["rev-parse", "HEAD"]);
    let index = raw(&root, &["ls-files", "--stage"]);
    let protected = changes();
    assert!(!protected.to_string().contains(".creator/pagini"));
    for args in [
        ["diff", "--cached", "--stat"],
        ["diff", "--cached", "--find-renames"],
    ] {
        let suggestion_input = git::run(&root, &args).unwrap();
        assert!(suggestion_input.contains("staged.txt"));
        assert!(!suggestion_input.contains("sample-private"));
        assert!(!suggestion_input.contains("private bytes"));
    }
    let error = action(
        json!({"action":"commit","message":"Do not leak","statusToken":protected["statusToken"]}),
    )
    .unwrap_err();
    assert_eq!(error.code, "private_page_staged");
    assert_eq!(raw(&root, &["rev-parse", "HEAD"]), head);
    assert_eq!(raw(&root, &["ls-files", "--stage"]), index);
}

#[test]
fn published_page_stays_out_of_managed_project_changes_and_commit_pr() {
    check(false);
}
#[test]
fn published_page_stays_out_of_agent_worktree_changes_and_commit_pr() {
    check(true);
}
