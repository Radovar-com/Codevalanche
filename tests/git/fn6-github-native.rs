#[cfg(test)]
use codevalanche_github::watch;
use codevalanche_workspace_web_core::{
    Clock, CommandOutput, CommandSpec, GeneratedText, GenerationKind, GithubAccess,
    NativeProcessService, NodePurpose, NodeRuntime, NodeRuntimeProvider, ProcessService,
    ProjectsContext, RootGuard, RunningProcess, TextGeneration, WebResult,
};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
struct Guard;
impl RootGuard for Guard {
    fn check(&self, _: &ProjectsContext, p: &Path, _: Option<&str>) -> WebResult<()> {
        codevalanche_projects::fs::assert_physical_directory(p)
    }
}
struct FixedClock;
impl Clock for FixedClock {
    fn now(&self) -> String {
        "2026-10-28T20:00:00.000Z".into()
    }
}
struct NoNode;
impl NodeRuntimeProvider for NoNode {
    fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
        panic!("GitHub must never call Node")
    }
}
#[derive(Default)]
struct Generation(Mutex<Vec<String>>);
impl TextGeneration for Generation {
    fn generate(
        &self,
        _: &ProjectsContext,
        kind: GenerationKind,
        model: &str,
        system: &str,
        prompt: &str,
        _: &AtomicBool,
    ) -> WebResult<GeneratedText> {
        self.0.lock().unwrap().push(format!("{system}\n{prompt}"));
        Ok(GeneratedText {
            text: match kind {
                GenerationKind::PullRequestDescription => {
                    "# Title: A generated title\n\nA generated body"
                }
                GenerationKind::CommitMessage => "A generated title\n\nA generated body",
            }
            .into(),
            model_id: model.into(),
        })
    }
}
#[derive(Default)]
struct Scripted {
    before_command: Mutex<
        Option<
            Arc<
                dyn Fn(&CommandSpec, &AtomicBool) -> Option<WebResult<CommandOutput>> + Send + Sync,
            >,
        >,
    >,
    after_local_success: Mutex<
        Option<
            Arc<
                dyn Fn(&CommandSpec, &AtomicBool) -> Option<WebResult<CommandOutput>> + Send + Sync,
            >,
        >,
    >,
    calls: Mutex<Vec<CommandSpec>>,
    pr: Mutex<Value>,
    clone_failure: AtomicBool,
    push_failure: AtomicBool,
    gh_failure: AtomicBool,
    tamper_after_switch: AtomicBool,
    cancel_after_switch: AtomicBool,
    cancel_read_after_switch: AtomicBool,
    pending_cancelled_head_read: AtomicBool,
    replace_checkout: AtomicBool,
    read_delay: Mutex<Option<Arc<(Mutex<bool>, std::sync::Condvar)>>>,
    active_reads: std::sync::atomic::AtomicUsize,
    cancelled_reads: std::sync::atomic::AtomicUsize,
    on_read_cancel: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}
fn bare_args(spec: &CommandSpec) -> Vec<&str> {
    let mut i = 0;
    while i < spec.args.len() {
        if spec.args[i] == "-c" {
            i += 2
        } else if spec.args[i].starts_with("--no-")
            || spec.args[i] == "--literal-pathspecs"
            || spec.args[i] == "--noglob-pathspecs"
            || spec.args[i].starts_with("--work-tree=")
        {
            i += 1
        } else {
            break;
        }
    }
    spec.args[i..].iter().map(String::as_str).collect()
}
fn output(stdout: impl Into<String>) -> WebResult<CommandOutput> {
    Ok(CommandOutput {
        exit_code: Some(0),
        stdout: stdout.into(),
        stderr: String::new(),
    })
}
impl ProcessService for Scripted {
    fn run(&self, spec: &CommandSpec, cancel: &AtomicBool) -> WebResult<CommandOutput> {
        self.calls.lock().unwrap().push(spec.clone());
        let callback = { self.before_command.lock().unwrap().clone() };
        if let Some(callback) = callback {
            if let Some(result) = callback(spec, cancel) {
                return result;
            }
        }
        if spec
            .program
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("fixture-gh")
        {
            match spec.args.get(1).map(String::as_str) {
                Some("status") => output(""),
                Some("list") => output("[]"),
                Some("create") => {
                    if self.gh_failure.load(Ordering::SeqCst) {
                        Ok(CommandOutput {
                            exit_code: Some(1),
                            stdout: String::new(),
                            stderr: "provider failed after request".into(),
                        })
                    } else {
                        output("https://github.com/octo/repo/pull/7\n")
                    }
                }
                Some("comment") => output(""),
                Some("view") => {
                    if spec.args.first().is_some_and(|s| s == "repo") {
                        return output(json!({"nameWithOwner":"octo/repo","url":"https://github.com/octo/repo","isPrivate":false,"defaultBranchRef":{"name":"main"}}).to_string());
                    }
                    self.active_reads.fetch_add(1, Ordering::SeqCst);
                    struct ActiveRead<'a>(&'a std::sync::atomic::AtomicUsize);
                    impl Drop for ActiveRead<'_> {
                        fn drop(&mut self) {
                            self.0.fetch_sub(1, Ordering::SeqCst);
                        }
                    }
                    let _active = ActiveRead(&self.active_reads);
                    if let Some(wait) = self.read_delay.lock().unwrap().clone() {
                        let (ready, cvar) = (&wait.0, &wait.1);
                        let mut ready = ready.lock().unwrap();
                        while !*ready {
                            if cancel.load(Ordering::SeqCst) {
                                self.cancelled_reads.fetch_add(1, Ordering::SeqCst);
                                if let Some(callback) = self.on_read_cancel.lock().unwrap().clone()
                                {
                                    callback()
                                }
                                return Err(codevalanche_workspace_web_core::ProjectsError::new(
                                    502,
                                    "process_cancelled",
                                    "The native command was cancelled.",
                                ));
                            }
                            ready = cvar
                                .wait_timeout(ready, Duration::from_millis(10))
                                .unwrap()
                                .0;
                        }
                    }
                    output(self.pr.lock().unwrap().to_string())
                }
                Some("merge") => output(""),
                _ => panic!("unexpected fixture gh args {:?}", spec.args),
            }
        } else {
            let args = bare_args(spec);
            if args.as_slice() == ["rev-parse", "--verify", "HEAD"]
                && self
                    .pending_cancelled_head_read
                    .swap(false, Ordering::SeqCst)
            {
                cancel.store(true, Ordering::SeqCst);
                return Err(codevalanche_workspace_web_core::ProjectsError::new(
                    502,
                    "process_cancelled",
                    "The native command was cancelled.",
                ));
            }
            if args.first() == Some(&"clone") {
                let root = spec.cwd.join(args.last().unwrap());
                if self.clone_failure.load(Ordering::SeqCst) {
                    fs::write(root.join("partial"), "partial").unwrap();
                    if self.replace_checkout.load(Ordering::SeqCst) {
                        fs::rename(&root, root.with_extension("retained")).unwrap();
                        fs::create_dir(&root).unwrap();
                        fs::write(root.join("user-owned"), "preserve this replacement").unwrap();
                    }
                    return Ok(CommandOutput {
                        exit_code: Some(1),
                        stdout: String::new(),
                        stderr: "fixture clone failed".into(),
                    });
                }
                fixture_git(&root, &["init", "--quiet"]);
                fixture_git(
                    &root,
                    &[
                        "config",
                        "--file",
                        ".git/config",
                        "remote.origin.url",
                        "https://github.com/octo/repo.git",
                    ],
                );
                return output("");
            }
            if args.first() == Some(&"push") {
                return if self.push_failure.load(Ordering::SeqCst) {
                    Ok(CommandOutput {
                        exit_code: Some(1),
                        stdout: "! [rejected] stale info".into(),
                        stderr: String::new(),
                    })
                } else {
                    output("ok")
                };
            }
            if args.first() == Some(&"ls-remote") {
                return Ok(CommandOutput {
                    exit_code: Some(2),
                    stdout: String::new(),
                    stderr: String::new(),
                });
            }
            let output = NativeProcessService.run(spec, cancel)?;
            if output.exit_code == Some(0) {
                let callback = { self.after_local_success.lock().unwrap().clone() };
                if let Some(callback) = callback {
                    if let Some(result) = callback(spec, cancel) {
                        return result;
                    }
                }
            }
            if args.first() == Some(&"switch") && output.exit_code == Some(0) {
                if self.cancel_after_switch.swap(false, Ordering::SeqCst) {
                    cancel.store(true, Ordering::SeqCst);
                    return Err(codevalanche_workspace_web_core::ProjectsError::new(
                        502,
                        "process_cancelled",
                        "The native command was cancelled.",
                    ));
                }
                if self.cancel_read_after_switch.swap(false, Ordering::SeqCst) {
                    self.pending_cancelled_head_read
                        .store(true, Ordering::SeqCst);
                }
            }
            if args.first() == Some(&"switch")
                && output.exit_code == Some(0)
                && self.tamper_after_switch.swap(false, Ordering::SeqCst)
            {
                fs::write(spec.cwd.join("change.txt"), "unreviewed replacement\n").unwrap();
                fixture_git(&spec.cwd, &["add", "--", "change.txt"]);
            }
            Ok(output)
        }
    }
    fn spawn(&self, _: &CommandSpec, _: &Path) -> WebResult<Box<dyn RunningProcess>> {
        panic!("GitHub must not spawn agents or servers")
    }
}
fn git_exe() -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .filter(|p| p.is_absolute())
        .map(|p| p.join(if cfg!(windows) { "git.exe" } else { "git" }))
        .find(|p| p.is_file())
        .unwrap()
        .canonicalize()
        .unwrap()
}
fn fixture_git(root: &Path, args: &[&str]) -> String {
    assert!(
        root.canonicalize().unwrap().starts_with(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../../../.fn6-tools/tmp")
                .canonicalize()
                .unwrap()
        ),
        "Git fixture must stay in its owned temp root"
    );
    let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let out = std::process::Command::new(git_exe())
        .current_dir(root)
        .args([
            "-c",
            &format!("core.hooksPath={null}"),
            "-c",
            "commit.gpgSign=false",
        ])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", null)
        .env("GIT_CONFIG_SYSTEM", null)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {:?}: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}
fn fixture() -> (tempfile::TempDir, Context, Value, Arc<Scripted>) {
    fixture_in(fixture_root(), init_fixture_repo)
}

fn fixture_root() -> PathBuf {
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "CARGO_TARGET_DIR must explicitly name the approved external target directory"
    );
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap();
    repository.join(".fn6-tools/tmp")
}

fn fixture_in(base: PathBuf, initialize: fn(&Path)) -> (tempfile::TempDir, Context, Value, Arc<Scripted>) {
    fs::create_dir_all(&base).unwrap();
    let temp = tempfile::Builder::new()
        .prefix("fn6-github-")
        .tempdir_in(&base)
        .unwrap();
    let projects = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "fixture-tenant".into(),
        owner_id: "fixture-owner".into(),
        now: FixedClock.now(),
        authorization: None,
    };
    fs::create_dir_all(&projects.profile_dir).unwrap();
    fs::create_dir_all(&projects.home_dir).unwrap();
    let root = projects.home_dir.join("repo");
    fs::create_dir(&root).unwrap();
    initialize(&root);
    fixture_context(temp, projects, root)
}

fn init_fixture_repo(root: &Path) {
    fixture_git(&root, &["init", "--quiet", "--initial-branch=main"]);
    fixture_git(
        &root,
        &["config", "--file", ".git/config", "user.name", "Fixture"],
    );
    fixture_git(
        &root,
        &[
            "config",
            "--file",
            ".git/config",
            "user.email",
            "fixture@example.invalid",
        ],
    );
    fixture_git(
        &root,
        &[
            "config",
            "--file",
            ".git/config",
            "remote.origin.url",
            "https://github.com/octo/repo.git",
        ],
    );
    fs::write(root.join("README.md"), "fixture\n").unwrap();
    fixture_git(&root, &["add", "--", "README.md"]);
    fixture_git(
        &root,
        &["commit", "--quiet", "--no-verify", "-m", "Fixture"],
    );
}

fn fixture_context(temp: tempfile::TempDir, projects: ProjectsContext, root: PathBuf) -> (tempfile::TempDir, Context, Value, Arc<Scripted>) {
    let m = codevalanche_projects::registry::handle(
        &projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"GitHub fixture","rootDir":root,"fidelityMode":"close"}),
    )
    .unwrap()["workspace"]
        .clone();
    let processes = Arc::new(Scripted::default());
    *processes.pr.lock().unwrap() =
        serde_json::from_str(include_str!("fn6-github-pr-fixture.json")).unwrap();
    let ctx = Context {
        projects,
        processes: processes.clone(),
        nodes: Arc::new(NoNode),
        github: Some(GithubAccess {
            executable: PathBuf::from(if cfg!(windows) {
                "fixture-gh.exe"
            } else {
                "fixture-gh"
            }),
            token: "synthetic-github-token".into(),
        }),
        git_executable: git_exe(),
        secrets: None,
        environment: BTreeMap::from([
            ("PATH".into(), std::env::var("PATH").unwrap()),
            ("GH_TOKEN".into(), "ambient-hostile".into()),
            ("NODE_OPTIONS".into(), "hostile".into()),
        ]),
        locale: "en".into(),
        desktop_launch_token: "fixture-launch-token".into(),
        github_import_root: Some(temp.path().to_owned()),
        root_guard: Arc::new(Guard),
        clock: Arc::new(FixedClock),
        generation: Arc::new(Generation::default()),
        default_model_id: Some("fixture-model".into()),
    };
    (temp, ctx, m, processes)
}
fn params(m: &Value, number: Option<&str>) -> Params {
    Params {
        workspace_id: m["id"].as_str().map(str::to_owned),
        number: number.map(str::to_owned),
    }
}

fn write_git_settings(path: &Path, git: Value) {
    fs::write(
        path,
        json!({"schemaVersion":"1.0.0","providers":[],"git":git}).to_string(),
    )
    .unwrap();
}

fn select_git_settings(ctx: &mut Context, implicit: Value, selected: Value) {
    write_git_settings(&ctx.projects.profile_dir.join("settings.json"), implicit);
    let path = ctx.projects.profile_dir.with_file_name("account-settings.json");
    write_git_settings(&path, selected);
    ctx.environment.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        path.to_string_lossy().into_owned(),
    );
}
fn request(m: &Value, method: &str, tail: &str, body: &Value) -> Request {
    Request::json_request(
        method,
        &format!(
            "/api/codevalanche/workspaces/{}/{tail}",
            m["id"].as_str().unwrap()
        ),
        body,
    )
    .unwrap()
}
#[test]
fn native_list_uses_explicit_token_private_config_and_exact_args() {
    let (_t, ctx, m, process) = fixture();
    let service = GithubService::new();
    let response = service.handle(
        &ctx,
        &request(&m, "GET", "pull-requests?state=all&limit=5", &Value::Null),
        &params(&m, None),
    );
    assert_eq!(response.status, 200, "{}", response.body);
    assert_eq!(
        response.body,
        json!({"ok":true,"state":"all","pullRequests":[],"count":0})
    );
    let calls = process.calls.lock().unwrap();
    let gh = calls
        .iter()
        .find(|c| c.args.first().is_some_and(|s| s == "pr"))
        .unwrap();
    assert_eq!(gh.env["GH_TOKEN"], "synthetic-github-token");
    assert!(!gh.env.contains_key("GH_REPO"));
    assert!(!gh.env.contains_key("NODE_OPTIONS"));
    assert!(Path::new(&gh.env["GH_CONFIG_DIR"]).starts_with(&ctx.projects.profile_dir));
    assert_eq!(
        gh.args,
        codevalanche_github::model::list_args(&json!({"state":"all","limit":5})).unwrap()
    );
}
#[test]
fn malformed_task_input_is_rejected_before_a_process() {
    let (_t, ctx, m, process) = fixture();
    let response = GithubService::new().handle(
        &ctx,
        &request(
            &m,
            "POST",
            "github-task",
            &json!({"action":"read","input":"not a GitHub link"}),
        ),
        &params(&m, None),
    );
    assert_eq!(response.status, 400);
    assert_eq!(response.body, json!({"ok":false,"code":"request_invalid"}));
    assert!(process.calls.lock().unwrap().is_empty());
}
#[test]
fn create_pr_uses_repo_template_and_native_preflight() {
    let (_t, mut ctx, m, process) = fixture();
    select_git_settings(
        &mut ctx,
        json!({"createDraftPullRequests":false}),
        json!({"createDraftPullRequests":true}),
    );
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fs::create_dir(root.join(".github")).unwrap();
    fs::write(
        root.join(".github/PULL_REQUEST_TEMPLATE.md"),
        "Template body",
    )
    .unwrap();
    let response = GithubService::new().handle(
        &ctx,
        &request(
            &m,
            "POST",
            "pull-requests",
            &json!({"title":"New PR"}),
        ),
        &params(&m, None),
    );
    assert_eq!(response.status, 201, "{}", response.body);
    assert_eq!(
        response.body["pullRequest"]["template"]["relativePath"],
        ".github/PULL_REQUEST_TEMPLATE.md"
    );
    let calls = process.calls.lock().unwrap();
    let create = calls
        .iter()
        .find(|c| c.args.get(1).is_some_and(|s| s == "create"))
        .unwrap();
    assert!(create
        .args
        .windows(2)
        .any(|a| a == ["--body", "Template body"]));
    assert!(create.args.contains(&"--draft".into()));
}
#[test]
fn create_pr_publishes_an_unpushed_branch_first_without_forcing() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["switch", "--quiet", "-c", "proba/inmultire"]);
    // As in any clone of the repository.
    fixture_git(root, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    let sha = fixture_git(root, &["rev-parse", "HEAD"]);
    let response = GithubService::new().handle(
        &ctx,
        &request(&m, "POST", "pull-requests", &json!({"title":"New PR","draft":true})),
        &params(&m, None),
    );
    assert_eq!(response.status, 201, "{}", response.body);
    let calls = process.calls.lock().unwrap();
    let push = calls
        .iter()
        .position(|c| bare_args(c).first() == Some(&"push"))
        .expect("the branch is published before the pull request");
    let create = calls
        .iter()
        .position(|c| c.args.get(1).is_some_and(|s| s == "create"))
        .unwrap();
    assert!(push < create);
    let args = bare_args(&calls[push]);
    assert_eq!(
        args,
        [
            "push",
            "--progress",
            "--porcelain",
            "https://github.com/octo/repo.git",
            &format!("{sha}:refs/heads/proba/inmultire")
        ]
    );
    assert!(!args.iter().any(|a| a.starts_with("--force")));
    drop(calls);
    // 1.1.72.12 probe: the branch then said "no upstream". It now tracks origin.
    assert_eq!(
        fixture_git(root, &["rev-parse", "--abbrev-ref", "proba/inmultire@{upstream}"]),
        "origin/proba/inmultire"
    );
    assert_eq!(fixture_git(root, &["rev-parse", "origin/proba/inmultire"]), sha);
}
#[test]
fn create_pr_never_pushes_the_default_branch_and_stops_on_a_rejected_push() {
    let (_t, ctx, m, process) = fixture();
    let response = GithubService::new().handle(
        &ctx,
        &request(&m, "POST", "pull-requests", &json!({"title":"New PR"})),
        &params(&m, None),
    );
    assert_eq!(response.status, 201, "{}", response.body);
    assert!(!process
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|c| bare_args(c).first() == Some(&"push")));
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["switch", "--quiet", "-c", "feature"]);
    process.calls.lock().unwrap().clear();
    process.push_failure.store(true, Ordering::SeqCst);
    let response = GithubService::new().handle(
        &ctx,
        &request(&m, "POST", "pull-requests", &json!({"title":"New PR"})),
        &params(&m, None),
    );
    assert_ne!(response.status, 201, "{}", response.body);
    assert!(!process
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|c| c.args.get(1).is_some_and(|s| s == "create")));
}
#[test]
fn lifecycle_published_branch_tracks_origin_once_its_pull_request_exists() {
    let (_t, ctx, m, _process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    fs::write(root.join("change.txt"), "reviewed
").unwrap();
    fixture_git(root, &["add", "--", "change.txt"]);
    let status = codevalanche_projects::git::status(root).unwrap();
    let response=GithubService::new().handle(&ctx,&request(&m,"POST","pull-requests",&json!({"title":"Lifecycle","body":"Reviewed","base":"main","lifecycle":{"branchMode":"create","branchName":"feature/tracked","commitMessage":"Reviewed commit","statusToken":status["statusToken"]}})),&params(&m,None));
    assert_eq!(response.status, 201, "{}", response.body);
    // 1.1.72.17 probe: the branch said "no upstream" beside its own pull request.
    assert_eq!(
        fixture_git(root, &["rev-parse", "--abbrev-ref", "feature/tracked@{upstream}"]),
        "origin/feature/tracked"
    );
    assert_eq!(
        fixture_git(root, &["rev-parse", "origin/feature/tracked"]),
        fixture_git(root, &["rev-parse", "feature/tracked"])
    );
}
#[test]
fn lifecycle_native_commit_and_lease_are_verified_and_unknown_pr_retains_branch() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fs::write(root.join("change.txt"), "reviewed\n").unwrap();
    fixture_git(root, &["add", "--", "change.txt"]);
    let status = codevalanche_projects::git::status(root).unwrap();
    process.gh_failure.store(true, Ordering::SeqCst);
    let response=GithubService::new().handle(&ctx,&request(&m,"POST","pull-requests",&json!({"title":"Lifecycle","body":"Reviewed","base":"main","lifecycle":{"branchMode":"create","branchName":"feature/native","commitMessage":"Reviewed commit","statusToken":status["statusToken"]}})),&params(&m,None));
    assert_eq!(response.status, 502, "{}", response.body);
    assert_eq!(
        response.body["code"], "pull_request_unknown",
        "{}",
        response.body
    );
    assert_eq!(
        response.body["receipt"]["rollback"]["remoteDisposition"],
        "published_retained"
    );
    assert_eq!(
        fixture_git(root, &["branch", "--show-current"]),
        "feature/native"
    );
    let calls = process.calls.lock().unwrap();
    let push = calls
        .iter()
        .find(|c| bare_args(c).first() == Some(&"push"))
        .unwrap();
    assert_ne!(push.cwd, root);
    assert!(push
        .args
        .iter()
        .any(|a| a == "--force-with-lease=refs/heads/feature/native:"));
    assert!(!push
        .args
        .iter()
        .any(|a| a.contains("synthetic-github-token")));
    assert!(push.env["GIT_CONFIG_VALUE_0"].starts_with("Authorization: Basic "));
}
#[test]
fn import_verifies_checkout_projects_registry_idempotency_and_clone_rollback() {
    let (_t, ctx, _m, process) = fixture();
    let service = GithubService::new();
    let body = json!({"source":"octo/repo","destinationParent":"ignored-by-config","startRequestId":"csr_nativeimport01","targetDirectoryName":"imported"});
    let mut req =
        Request::json_request("POST", "/api/codevalanche/workspaces/import-github", &body).unwrap();
    req.headers.insert(
        "x-codevalanche-desktop-launch-token".into(),
        ctx.desktop_launch_token.clone(),
    );
    let first = service.handle(&ctx, &req, &Params::default());
    assert_eq!(first.status, 201, "{}", first.body);
    assert_eq!(first.body["workspace"]["lifecycle"], "ready");
    let second = service.handle(&ctx, &req, &Params::default());
    assert_eq!(second.status, 201);
    assert_eq!(
        second.body["workspace"]["id"],
        first.body["workspace"]["id"]
    );
    assert_eq!(
        process
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| bare_args(c).first() == Some(&"clone"))
            .count(),
        1
    );
    // How long it takes depends on the repository: only silence ends it.
    assert!(process.calls.lock().unwrap().iter().any(|c| {
        bare_args(c).starts_with(&["clone", "--progress"]) && c.ends_on_silence
    }));
    process.clone_failure.store(true, Ordering::SeqCst);
    let bad = json!({"source":"octo/repo","destinationParent":"ignored","startRequestId":"csr_nativeimport02","targetDirectoryName":"failed"});
    req.raw_body = serde_json::to_vec(&bad).unwrap();
    let response = service.handle(&ctx, &req, &Params::default());
    assert_eq!(response.status, 502, "{}", response.body);
    assert!(!ctx
        .github_import_root
        .as_ref()
        .unwrap()
        .join("failed")
        .exists());
}
fn watch_req(m: &Value, method: &str, body: &Value) -> Request {
    request(m, method, "pull-requests/4211/watch", body)
}
fn watch_status(service: &GithubService, ctx: &Context, m: &Value) -> Value {
    let response = service.handle(
        ctx,
        &watch_req(m, "GET", &Value::Null),
        &params(m, Some("4211")),
    );
    assert_eq!(response.status, 200, "{}", response.body);
    response.body["watch"].clone()
}
fn wait_fix(service: &GithubService, ctx: &Context, m: &Value) -> Value {
    wait_watch(service, ctx, m, "pendingFix")
}
fn wait_watch(service: &GithubService, ctx: &Context, m: &Value, field: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let watch = watch_status(service, ctx, m);
        if !watch[field].is_null() {
            return watch;
        }
        assert!(
            Instant::now() < deadline,
            "watch did not produce composer pendingFix: {watch}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}
#[test]
fn watch_scheduler_persists_restores_and_hands_fix_to_composer_only() {
    let (_t, mut ctx, m, _process) = fixture();
    select_git_settings(
        &mut ctx,
        json!({"watchAndFixPullRequests":false,"watchInstructions":"Instructions from the implicit file"}),
        json!({"watchAndFixPullRequests":true,"watchInstructions":"Preserve instructions verbatim","pullRequestMergeMethod":"squash"}),
    );
    let service = GithubService::new();
    let started = service.handle(
        &ctx,
        &watch_req(&m, "POST", &json!({"action":"start"})),
        &params(&m, Some("4211")),
    );
    assert_eq!(started.status, 200, "{}", started.body);
    let status = service.handle(
        &ctx,
        &watch_req(&m, "GET", &Value::Null),
        &params(&m, Some("4211")),
    );
    assert_eq!(status.status, 200, "{}", status.body);
    assert_eq!(status.body["settings"]["watchAndFixPullRequests"], true);
    assert_eq!(status.body["settings"]["pullRequestMergeMethod"], "squash");
    let fix = wait_fix(&service, &ctx, &m);
    assert!(fix["pendingFix"]["prompt"]
        .as_str()
        .unwrap()
        .contains("Preserve instructions verbatim"));
    assert!(fix["pendingFix"]["runId"].is_null());
    let conversation = service.handle(
        &ctx,
        &watch_req(
            &m,
            "POST",
            &json!({"action":"set_conversation","conversationId":"pr-own-conversation"}),
        ),
        &params(&m, Some("4211")),
    );
    assert_eq!(conversation.status, 200);
    let document =
        fs::read_to_string(ctx.projects.profile_dir.join("pull-request-watches.json")).unwrap();
    assert!(!document.contains("synthetic-github-token"));
    assert!(!document.contains("repositoryPath"));
    assert!(!document.contains("pendingFix"));
    assert!(document.contains("pr-own-conversation"));
    drop(service);
    let service = GithubService::new();
    let restored = wait_fix(&service, &ctx, &m);
    assert_eq!(restored["conversationId"], "pr-own-conversation");
    assert_eq!(
        restored["pendingFix"]["fixKey"],
        fix["pendingFix"]["fixKey"]
    );
    let ack=service.handle(&ctx,&watch_req(&m,"POST",&json!({"action":"acknowledge_fix","fixKey":restored["pendingFix"]["fixKey"],"runId":"composer-run"})),&params(&m,Some("4211")));
    assert_eq!(ack.body["watch"]["pendingFix"]["runId"], "composer-run");
    let stopped = service.handle(
        &ctx,
        &watch_req(&m, "POST", &json!({"action":"stop"})),
        &params(&m, Some("4211")),
    );
    assert_eq!(stopped.status, 200);
    assert_eq!(stopped.body["watch"]["active"], false);
    assert_eq!(
        watch::read_document(
            &fs::read_to_string(ctx.projects.profile_dir.join("pull-request-watches.json"))
                .unwrap()
        )["entries"],
        json!([])
    );
}
#[test]
fn stop_fences_inflight_read_and_failed_persistence_is_retryable() {
    let (_t, ctx, m, process) = fixture();
    write_git_settings(
        &ctx.projects.profile_dir.join("settings.json"),
        json!({"watchAndFixPullRequests":true,"autoMergeWhenReady":true}),
    );
    let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    *process.read_delay.lock().unwrap() = Some(gate.clone());
    let service = GithubService::new();
    service.handle(
        &ctx,
        &watch_req(&m, "POST", &json!({"action":"start"})),
        &params(&m, Some("4211")),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while !process.calls.lock().unwrap().iter().any(|c| {
        c.args.first().is_some_and(|s| s == "pr") && c.args.get(1).is_some_and(|s| s == "view")
    }) {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let file = ctx.projects.profile_dir.join("pull-request-watches.json");
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    let stopped = service.handle(
        &ctx,
        &watch_req(&m, "POST", &json!({"action":"stop"})),
        &params(&m, Some("4211")),
    );
    assert_eq!(stopped.status, 500, "{}", stopped.body);
    assert_eq!(stopped.body["code"], "watch_stop_not_saved");
    assert_eq!(stopped.body["watch"]["active"], false);
    *gate.0.lock().unwrap() = true;
    gate.1.notify_all();
    std::thread::sleep(Duration::from_millis(100));
    let status = watch_status(&service, &ctx, &m);
    assert!(status["pendingFix"].is_null());
    assert_eq!(status["active"], false);
    assert!(!process
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|c| c.args.get(1).is_some_and(|s| s == "merge")));
    fs::remove_dir(&file).unwrap();
    let retry = service.handle(
        &ctx,
        &watch_req(&m, "POST", &json!({"action":"stop"})),
        &params(&m, Some("4211")),
    );
    assert_eq!(retry.status, 200, "{}", retry.body);
}
#[test]
fn description_generation_uses_trusted_model_port_and_untrusted_repository_envelopes() {
    let (_t, mut ctx, m, _process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["switch", "-c", "feature/generation"]);
    fs::write(root.join("change.txt"), "generation fixture\n").unwrap();
    fixture_git(root, &["add", "--", "change.txt"]);
    fixture_git(
        root,
        &[
            "commit",
            "--quiet",
            "--no-verify",
            "-m",
            "Describe generation change",
        ],
    );
    let generation = Arc::new(Generation::default());
    ctx.generation = generation.clone();
    select_git_settings(
        &mut ctx,
        json!({"pullRequestInstructions":"Instructions from the implicit file"}),
        json!({"pullRequestInstructions":"Follow this exact instruction"}),
    );
    let response = GithubService::new().handle(
        &ctx,
        &request(
            &m,
            "POST",
            "pull-requests",
            &json!({"generate":"description","base":"main","modelId":"explicit-model"}),
        ),
        &params(&m, None),
    );
    assert_eq!(response.status, 200, "{}", response.body);
    assert_eq!(response.body["suggestion"]["modelId"], "explicit-model");
    assert_eq!(response.body["suggestion"]["title"], "A generated title");
    assert_eq!(response.body["suggestion"]["instructionsApplied"], true);
    let calls = generation.0.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert!(calls[0].contains("<<<CODEVALANCHE_UNTRUSTED_DATA"));
    assert!(calls[0].contains("Follow this exact instruction"));
    assert!(!calls[0].contains("Instructions from the implicit file"));
}
#[test]
fn lifecycle_blocks_external_filter_before_branch_materialization() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fs::write(root.join("change.txt"), "reviewed\n").unwrap();
    fixture_git(root, &["add", "--", "change.txt"]);
    let status = codevalanche_projects::git::status(root).unwrap();
    fixture_git(
        root,
        &[
            "config",
            "--file",
            ".git/config",
            "filter.untrusted.smudge",
            "false",
        ],
    );
    let response=GithubService::new().handle(&ctx,&request(&m,"POST","pull-requests",&json!({"title":"No filter execution","body":"Reviewed","base":"main","lifecycle":{"branchMode":"create","branchName":"feature/filter","commitMessage":"Reviewed commit","statusToken":status["statusToken"]}})),&params(&m,None));
    assert_eq!(response.status, 502, "{}", response.body);
    assert!(
        process
            .calls
            .lock()
            .unwrap()
            .iter()
            .all(|c| bare_args(c).first() != Some(&"switch")),
        "branch checkout must not precede Git filter admission"
    );
    assert_eq!(fixture_git(root, &["branch", "--show-current"]), "main");
}
struct ActivityHttp(Vec<codevalanche_github::activity::HttpRequest>);
impl codevalanche_github::activity::HttpTransport for ActivityHttp {
    fn get(
        &mut self,
        request: &codevalanche_github::activity::HttpRequest,
    ) -> codevalanche_github::Result<codevalanche_github::activity::HttpResponse> {
        self.0.push(codevalanche_github::activity::HttpRequest {
            url: request.url.clone(),
            headers: request.headers.clone(),
            cache: request.cache,
            policy: request.policy,
        });
        Ok(codevalanche_github::activity::HttpResponse {
            status: 200,
            body: b"[]".to_vec(),
        })
    }
    fn get_many(
        &mut self,
        _: &[codevalanche_github::activity::HttpRequest],
    ) -> Vec<codevalanche_github::Result<codevalanche_github::activity::HttpResponse>> {
        panic!("empty list needs no fanout")
    }
}
#[test]
fn fn1_activity_pr_binding_uses_fn6a_model_and_native_http_authority() {
    let (_t, ctx, m, _process) = fixture();
    let mut http = ActivityHttp(vec![]);
    let response = GithubService::new()
        .current_pull_request(
            &ctx,
            &request(&m, "GET", "git?view=pull-request", &Value::Null),
            m["id"].as_str().unwrap(),
            &mut http,
        )
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.body["pullRequest"]["available"], true);
    assert!(response.body["pullRequest"]["pullRequest"].is_null());
    assert_eq!(http.0.len(), 1);
    assert_eq!(
        http.0[0].headers["authorization"],
        "Bearer synthetic-github-token"
    );
    assert!(http.0[0]
        .url
        .starts_with("https://api.github.com/repos/octo/repo/pulls?"));
    assert_eq!(http.0[0].policy.max_redirects, 0);
}
#[test]
fn lifecycle_review_swap_and_remote_rejection_restore_without_losing_bytes() {
    for tamper in [true, false] {
        let (_t, ctx, m, process) = fixture();
        let root = Path::new(m["rootDir"].as_str().unwrap());
        fs::write(root.join("change.txt"), "reviewed\n").unwrap();
        fixture_git(root, &["add", "--", "change.txt"]);
        let status = codevalanche_projects::git::status(root).unwrap();
        process.tamper_after_switch.store(tamper, Ordering::SeqCst);
        process.push_failure.store(!tamper, Ordering::SeqCst);
        let response=GithubService::new().handle(&ctx,&request(&m,"POST","pull-requests",&json!({"title":"Reviewed","body":"Reviewed","base":"main","lifecycle":{"branchMode":"create","branchName":"feature/rollback","commitMessage":"Reviewed commit","statusToken":status["statusToken"]}})),&params(&m,None));
        assert_eq!(
            response.status,
            if tamper { 400 } else { 409 },
            "{}",
            response.body
        );
        assert_eq!(
            response.body["receipt"]["rollback"]["localRestoration"],
            if tamper { "partial" } else { "complete" },
            "{}",
            response.body
        );
        assert_eq!(fixture_git(root, &["branch", "--show-current"]), "main");
        assert_eq!(
            fixture_git(root, &["branch", "--list", "feature/rollback"]),
            ""
        );
        assert_eq!(
            fs::read_to_string(root.join("change.txt")).unwrap(),
            if tamper {
                "unreviewed replacement\n"
            } else {
                "reviewed\n"
            }
        );
        assert_eq!(
            fixture_git(root, &["diff", "--cached", "--name-only"]),
            if tamper { "change.txt" } else { "" }
        );
        if tamper {
            // Explicit review ruling: an externally changed precommit index is
            // retained with an honest conflict, not discarded to mimic legacy.
            assert!(response.body["receipt"]["rollback"]["errors"]
                .to_string()
                .contains("index changed outside the reviewed request"));
            assert!(process
                .calls
                .lock()
                .unwrap()
                .iter()
                .all(|c| bare_args(c).first() != Some(&"push")));
        } else {
            assert_eq!(
                response.body["receipt"]["rollback"]["remoteDisposition"],
                "not_published"
            );
        }
    }
}
#[test]
fn import_cleanup_never_removes_a_replacement_checkout() {
    let (_t, ctx, _m, process) = fixture();
    process.clone_failure.store(true, Ordering::SeqCst);
    process.replace_checkout.store(true, Ordering::SeqCst);
    let mut req=Request::json_request("POST","/api/codevalanche/workspaces/import-github",&json!({"source":"octo/repo","destinationParent":"ignored","startRequestId":"csr_replacecheckout1","targetDirectoryName":"replaced"})).unwrap();
    req.headers.insert(
        "x-codevalanche-desktop-launch-token".into(),
        ctx.desktop_launch_token.clone(),
    );
    let response = GithubService::new().handle(&ctx, &req, &Params::default());
    assert_eq!(response.status, 502, "{}", response.body);
    assert_eq!(
        fs::read_to_string(
            ctx.github_import_root
                .as_ref()
                .unwrap()
                .join("replaced/user-owned")
        )
        .unwrap(),
        "preserve this replacement"
    );
}
#[test]
fn fn1_commit_suggestion_binding_calls_metered_generation_without_committing() {
    let (_t, mut ctx, m, _process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fs::write(root.join("change.txt"), "staged suggestion\n").unwrap();
    fixture_git(root, &["add", "--", "change.txt"]);
    fs::create_dir_all(root.join(".creator/pagini/private-version")).unwrap();
    fs::write(root.join(".creator/pagini/private-version/page.html"), "not-for-the-suggestion").unwrap();
    fixture_git(root, &["add", "-f", "--", ".creator/pagini/private-version/page.html"]);
    let before = fixture_git(root, &["rev-parse", "HEAD"]);
    let generation = Arc::new(Generation::default());
    ctx.generation = generation.clone();
    select_git_settings(
        &mut ctx,
        json!({"commitInstructions":"Instructions from the implicit file"}),
        json!({"commitInstructions":"Use the account selected settings"}),
    );
    let body = json!({"action":"suggest-commit-message","modelId":"explicit-model"});
    let service = GithubService::new();
    let req = request(&m, "POST", "git", &body);
    let id = m["id"].as_str().unwrap();
    let response = service.suggest_commit_message(&ctx, &req, id, &body).unwrap();
    assert_eq!(response.status, 200, "{}", response.body);
    assert_eq!(response.body["suggestion"]["modelId"], "explicit-model");
    assert_eq!(fixture_git(root, &["rev-parse", "HEAD"]), before);
    assert_eq!(generation.0.lock().unwrap().len(), 1);
    assert!(generation.0.lock().unwrap()[0]
        .contains("the repository's staged changes (file names and diff)"));
    assert!(generation.0.lock().unwrap()[0].contains("Use the account selected settings"));
    assert!(!generation.0.lock().unwrap()[0].contains("Instructions from the implicit file"));

    {
        let captured = generation.0.lock().unwrap();
        assert!(captured[0].contains("change.txt") && captured[0].contains("staged suggestion"));
        assert!(!captured[0].contains("private-version") && !captured[0].contains("not-for-the-suggestion"));
    }

    let missing = ctx.projects.profile_dir.with_file_name("absent-settings.json");
    ctx.environment.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        missing.to_string_lossy().into_owned(),
    );
    let Err(error) = service.suggest_commit_message(&ctx, &req, id, &body) else {
        panic!("a declared missing document must refuse generation");
    };
    assert_eq!(error.code, "settings_unavailable");
    assert_eq!(generation.0.lock().unwrap().len(), 1);
}
#[test]
fn pr_reads_preserve_gh_remote_selection_without_requiring_origin() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(
        root,
        &[
            "config",
            "--file",
            ".git/config",
            "--remove-section",
            "remote.origin",
        ],
    );
    fixture_git(
        root,
        &[
            "config",
            "--file",
            ".git/config",
            "remote.upstream.url",
            "https://github.com/octo/repo.git",
        ],
    );
    let response = GithubService::new().handle(
        &ctx,
        &request(&m, "GET", "pull-requests", &Value::Null),
        &params(&m, None),
    );
    assert_eq!(response.status, 200, "{}", response.body);
    let calls = process.calls.lock().unwrap();
    let gh = calls
        .iter()
        .find(|c| c.args.first().is_some_and(|s| s == "pr"))
        .unwrap();
    assert!(
        !gh.env.contains_key("GH_REPO"),
        "read and watch must preserve gh's existing remote-selection behavior"
    );
}
#[test]
fn invalid_pr_title_after_push_is_a_known_refusal_with_compensation() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fs::write(root.join("change.txt"), "reviewed\n").unwrap();
    fixture_git(root, &["add", "--", "change.txt"]);
    let status = codevalanche_projects::git::status(root).unwrap();
    let response=GithubService::new().handle(&ctx,&request(&m,"POST","pull-requests",&json!({"title":"","body":"Reviewed","base":"main","lifecycle":{"branchMode":"create","branchName":"feature/invalid-title","commitMessage":"Reviewed commit","statusToken":status["statusToken"]}})),&params(&m,None));
    assert_eq!(response.status, 400, "{}", response.body);
    assert_eq!(response.body["code"], "request_invalid");
    assert_eq!(
        response.body["receipt"]["rollback"]["remoteDisposition"],
        "deleted"
    );
    assert_eq!(fixture_git(root, &["branch", "--show-current"]), "main");
    assert_eq!(
        fs::read_to_string(root.join("change.txt")).unwrap(),
        "reviewed\n"
    );
    assert!(process
        .calls
        .lock()
        .unwrap()
        .iter()
        .all(|c| c.args.get(1).map(String::as_str) != Some("create")));
}
#[test]
fn description_generation_uses_the_projects_default_branch_fallback() {
    let (_t, ctx, m, _process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["branch", "-m", "master"]);
    fixture_git(root, &["switch", "-c", "feature/master-base"]);
    fs::write(root.join("change.txt"), "master branch fixture\n").unwrap();
    fixture_git(root, &["add", "--", "change.txt"]);
    fixture_git(
        root,
        &["commit", "--quiet", "--no-verify", "-m", "Describe change"],
    );
    let response = GithubService::new().handle(
        &ctx,
        &request(
            &m,
            "POST",
            "pull-requests",
            &json!({"generate":"description"}),
        ),
        &params(&m, None),
    );
    assert_eq!(response.status, 200, "{}", response.body);
}
#[test]
fn refreshed_github_authority_fences_an_old_inflight_watch_read() {
    let (_t, ctx, m, process) = fixture();
    write_git_settings(
        &ctx.projects.profile_dir.join("settings.json"),
        json!({"watchAndFixPullRequests":true,"autoMergeWhenReady":true}),
    );
    let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    *process.read_delay.lock().unwrap() = Some(gate.clone());
    let service = GithubService::new();
    service.handle(
        &ctx,
        &watch_req(&m, "POST", &json!({"action":"start"})),
        &params(&m, Some("4211")),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while !process.calls.lock().unwrap().iter().any(|c| {
        c.args.first().is_some_and(|s| s == "pr") && c.args.get(1).is_some_and(|s| s == "view")
    }) {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let mut signed_out = ctx.clone();
    signed_out.github = None;
    service.resume_watches(&signed_out).unwrap();
    let _ = watch_status(&service, &signed_out, &m);
    *gate.0.lock().unwrap() = true;
    gate.1.notify_all();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let watch = watch_status(&service, &signed_out, &m);
        if !watch["lastTickAt"].is_null() {
            assert!(
                watch["pendingFix"].is_null(),
                "old GitHub authority must not publish a pending fix: {watch}"
            );
            break;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!process
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|c| c.args.get(1).is_some_and(|s| s == "merge")));
}
#[test]
fn suspension_preserves_kept_watches_stops_polling_and_allows_resume() {
    let (_t, mut ctx, m, process) = fixture();
    struct AdvancingClock(std::sync::atomic::AtomicI64);
    impl Clock for AdvancingClock {
        fn now(&self) -> String {
            (chrono::DateTime::parse_from_rfc3339(&FixedClock.now()).unwrap()
                + chrono::TimeDelta::milliseconds(self.0.load(Ordering::SeqCst)))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        }
    }
    let clock = Arc::new(AdvancingClock(std::sync::atomic::AtomicI64::new(0)));
    ctx.clock = clock.clone();
    fs::write(
        ctx.projects.profile_dir.join("settings.json"),
        json!({"git":{"watchAndFixPullRequests":true}}).to_string(),
    )
    .unwrap();
    let service = GithubService::new();
    service.handle(
        &ctx,
        &watch_req(&m, "POST", &json!({"action":"start"})),
        &params(&m, Some("4211")),
    );
    let initial = wait_fix(&service, &ctx, &m);
    let file = ctx.projects.profile_dir.join("pull-request-watches.json");
    let kept = fs::read(&file).unwrap();
    service.suspend_watches(&ctx).unwrap();
    assert!(service.watches.lock().unwrap().is_empty());
    assert_eq!(fs::read(&file).unwrap(), kept);
    let calls = process.calls.lock().unwrap().len();
    let refused = service.handle(
        &ctx,
        &watch_req(&m, "GET", &Value::Null),
        &params(&m, Some("4211")),
    );
    assert_eq!(refused.status, 503);
    assert!(service.watches.lock().unwrap().is_empty());
    clock.0.fetch_add(120_000, Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(250));
    assert_eq!(
        process.calls.lock().unwrap().len(),
        calls,
        "suspended owners must not poll after the next deadline"
    );
    service.resume_watches(&ctx).unwrap();
    let restored = wait_fix(&service, &ctx, &m);
    assert_eq!(restored["active"], true);
    assert_eq!(
        restored["pendingFix"]["fixKey"],
        initial["pendingFix"]["fixKey"]
    );
    service.suspend_watches(&ctx).unwrap();
    assert!(service.watches.lock().unwrap().is_empty());
    assert!(file.is_file());
}
#[test]
fn suspension_cancels_and_collects_workers_outside_the_owner_map_lock() {
    let (_t, ctx, m, process) = fixture();
    write_git_settings(
        &ctx.projects.profile_dir.join("settings.json"),
        json!({"watchAndFixPullRequests":true}),
    );
    let service = Arc::new(GithubService::new());
    let unlocked = Arc::new(AtomicBool::new(false));
    let weak = Arc::downgrade(&service);
    let observed = unlocked.clone();
    *process.on_read_cancel.lock().unwrap() = Some(Arc::new(move || {
        let service = weak.upgrade().unwrap();
        observed.store(service.watches.try_lock().is_ok(), Ordering::SeqCst);
    }));
    *process.read_delay.lock().unwrap() =
        Some(Arc::new((Mutex::new(false), std::sync::Condvar::new())));
    service.handle(
        &ctx,
        &watch_req(&m, "POST", &json!({"action":"start"})),
        &params(&m, Some("4211")),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while process.active_reads.load(Ordering::SeqCst) == 0 {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let file = ctx.projects.profile_dir.join("pull-request-watches.json");
    let kept = fs::read(&file).unwrap();
    service.suspend_watches(&ctx).unwrap();
    assert_eq!(
        process.active_reads.load(Ordering::SeqCst),
        0,
        "suspend must wait until the in-flight read is collected"
    );
    assert_eq!(process.cancelled_reads.load(Ordering::SeqCst), 1);
    assert!(
        unlocked.load(Ordering::SeqCst),
        "joining workers while holding the owner map can deadlock callbacks"
    );
    assert_eq!(fs::read(file).unwrap(), kept);
    assert!(service.watches.lock().unwrap().is_empty());
}
#[test]
fn suspension_collects_known_owner_after_profile_was_deleted() {
    let (_t, ctx, m, process) = fixture();
    write_git_settings(
        &ctx.projects.profile_dir.join("settings.json"),
        json!({"watchAndFixPullRequests":true}),
    );
    *process.read_delay.lock().unwrap() =
        Some(Arc::new((Mutex::new(false), std::sync::Condvar::new())));
    let service = GithubService::new();
    service.handle(
        &ctx,
        &watch_req(&m, "POST", &json!({"action":"start"})),
        &params(&m, Some("4211")),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while process.active_reads.load(Ordering::SeqCst) == 0 {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let profile = ctx.projects.profile_dir.canonicalize().unwrap();
    let temp_root = ctx
        .projects
        .home_dir
        .parent()
        .unwrap()
        .canonicalize()
        .unwrap();
    assert!(profile.starts_with(&temp_root));
    fs::remove_dir_all(&profile).unwrap();
    assert!(!profile.exists());
    service.suspend_watches(&ctx).unwrap();
    assert_eq!(process.active_reads.load(Ordering::SeqCst), 0);
    assert_eq!(process.cancelled_reads.load(Ordering::SeqCst), 1);
    assert!(service.watches.lock().unwrap().is_empty());
    assert!(
        !profile.exists(),
        "shutdown must not recreate a removed profile"
    );
    service.suspend_watches(&ctx).unwrap();
}
fn cancelled_switch_case(create: bool, cancel_switch: bool) {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let branch = if create {
        "feature/cancel-create"
    } else {
        "feature/cancel-attach"
    };
    let original = fixture_git(root, &["rev-parse", "HEAD"]);
    let target_before = if create {
        None
    } else {
        fixture_git(root, &["switch", "-c", branch]);
        fs::write(root.join("target-only.txt"), "preexisting target commits\n").unwrap();
        fixture_git(root, &["add", "--", "target-only.txt"]);
        fixture_git(
            root,
            &[
                "commit",
                "--quiet",
                "--no-verify",
                "-m",
                "Preexisting divergent attach branch",
            ],
        );
        let oid = fixture_git(root, &["rev-parse", "HEAD"]);
        assert_ne!(oid, original);
        fixture_git(root, &["switch", "main"]);
        Some(oid)
    };
    fs::write(root.join("change.txt"), "reviewed staged bytes\n").unwrap();
    fixture_git(root, &["add", "--", "change.txt"]);
    let reviewed = codevalanche_projects::git::status(root).unwrap();
    process
        .cancel_after_switch
        .store(cancel_switch, Ordering::SeqCst);
    process
        .cancel_read_after_switch
        .store(!cancel_switch, Ordering::SeqCst);
    let req = request(
        &m,
        "POST",
        "pull-requests",
        &json!({"title":"Cancel safely","body":"Reviewed","base":"main","lifecycle":{"branchMode":if create{"create"}else{"attach"},"branchName":branch,"commitMessage":"Reviewed commit","statusToken":reviewed["statusToken"]}}),
    );
    let response = GithubService::new().handle(&ctx, &req, &params(&m, None));
    assert_eq!(response.status, 503, "{}", response.body);
    assert!(req.cancelled.load(Ordering::SeqCst));
    assert_eq!(
        fixture_git(root, &["branch", "--show-current"]),
        "main",
        "{}",
        response.body
    );
    assert_eq!(
        fixture_git(root, &["rev-parse", "refs/heads/main"]),
        original
    );
    if let Some(target_before) = target_before {
        assert_eq!(
            fixture_git(root, &["rev-parse", &format!("refs/heads/{branch}")]),
            target_before,
            "preexisting divergent branch must retain every commit"
        );
    } else {
        assert_eq!(fixture_git(root, &["branch", "--list", branch]), "");
    }
    assert_eq!(
        codevalanche_projects::git::status(root).unwrap()["statusToken"],
        reviewed["statusToken"],
        "cancelled checkout must preserve the original staged/index state"
    );
    assert_eq!(
        response.body["receipt"]["rollback"]["localRestoration"], "complete",
        "{}",
        response.body
    );
    assert!(process
        .calls
        .lock()
        .unwrap()
        .iter()
        .all(|c| !matches!(bare_args(c).first(), Some(&"reset"))));
}
#[test]
fn cancelled_switch_create_restores_original_and_removes_only_owned_ref() {
    cancelled_switch_case(true, true)
}
#[test]
fn cancelled_switch_attach_preserves_divergent_preexisting_head() {
    cancelled_switch_case(false, true)
}
#[test]
fn cancelled_switch_following_head_read_preserves_divergent_attach_head() {
    cancelled_switch_case(false, false)
}
fn cancelled_command(cancel: &AtomicBool) -> WebResult<CommandOutput> {
    cancel.store(true, Ordering::SeqCst);
    Err(codevalanche_workspace_web_core::ProjectsError::new(
        502,
        "process_cancelled",
        "The native command was cancelled.",
    ))
}
fn stage_lifecycle(root: &Path) -> Value {
    fs::write(root.join("change.txt"), "reviewed staged bytes\n").unwrap();
    fixture_git(root, &["add", "--", "change.txt"]);
    codevalanche_projects::git::status(root).unwrap()
}
fn lifecycle_request(m: &Value, mode: &str, branch: &str, reviewed: &Value) -> Request {
    request(
        m,
        "POST",
        "pull-requests",
        &json!({"title":"Safety fixture","body":"Reviewed","base":"main","lifecycle":{"branchMode":mode,"branchName":branch,"commitMessage":"Reviewed commit","statusToken":reviewed["statusToken"]}}),
    )
}
#[test]
fn cancelled_owned_ref_reservation_is_recovered_without_a_checkout() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let reviewed = stage_lifecycle(root);
    *process.after_local_success.lock().unwrap() = Some(Arc::new(|spec, cancel| {
        let args = bare_args(spec);
        (args.first() == Some(&"update-ref") && args.contains(&"--create-reflog"))
            .then(|| cancelled_command(cancel))
    }));
    let response = GithubService::new().handle(
        &ctx,
        &lifecycle_request(&m, "create", "feature/reserve-cancel", &reviewed),
        &params(&m, None),
    );
    assert_eq!(response.status, 503, "{}", response.body);
    assert_eq!(
        response.body["receipt"]["rollback"]["localRestoration"], "complete",
        "{}",
        response.body
    );
    assert_eq!(
        fixture_git(root, &["branch", "--list", "feature/reserve-cancel"]),
        ""
    );
    assert_eq!(
        codevalanche_projects::git::status(root).unwrap()["statusToken"],
        reviewed["statusToken"]
    );
    assert!(process
        .calls
        .lock()
        .unwrap()
        .iter()
        .all(|spec| bare_args(spec).first() != Some(&"switch")));
}
#[test]
fn a_racing_external_new_ref_is_never_deleted_by_cancelled_creation() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let reviewed = stage_lifecycle(root);
    let original = fixture_git(root, &["rev-parse", "HEAD"]);
    let once = Arc::new(AtomicBool::new(false));
    *process.before_command.lock().unwrap() = Some(Arc::new(move |spec, cancel| {
        let args = bare_args(spec);
        if args.first() == Some(&"update-ref")
            && args.contains(&"--create-reflog")
            && !once.swap(true, Ordering::SeqCst)
        {
            let branch = args
                .iter()
                .find_map(|arg| arg.strip_prefix("refs/heads/"))
                .unwrap();
            fixture_git(&spec.cwd, &["branch", branch]);
            return Some(cancelled_command(cancel));
        }
        None
    }));
    let response = GithubService::new().handle(
        &ctx,
        &lifecycle_request(&m, "create", "feature/external-race", &reviewed),
        &params(&m, None),
    );
    assert_eq!(response.status, 503);
    assert_eq!(fixture_git(root, &["branch", "--show-current"]), "main");
    assert_eq!(
        fixture_git(root, &["rev-parse", "refs/heads/feature/external-race"]),
        original
    );
    assert_eq!(
        codevalanche_projects::git::status(root).unwrap()["statusToken"],
        reviewed["statusToken"]
    );
    assert_eq!(response.body["receipt"]["rollback"]["status"], "partial");
    assert!(!response.body["receipt"]["rollback"]["actions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|action| action == "delete_local_branch"));
}
fn copy_fixture_directory(source: &Path, target: &Path) {
    assert!(source.canonicalize().unwrap().starts_with(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../.fn6-tools/tmp")
            .canonicalize()
            .unwrap()
    ));
    fs::create_dir(target).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let kind = entry.file_type().unwrap();
        assert!(!kind.is_symlink());
        let destination = target.join(entry.file_name());
        if kind.is_dir() {
            copy_fixture_directory(&entry.path(), &destination)
        } else {
            fs::copy(entry.path(), destination).unwrap();
        }
    }
}
#[test]
fn a_replaced_git_directory_with_identical_refs_is_never_compensated() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let reviewed = stage_lifecycle(root);
    let once = Arc::new(AtomicBool::new(false));
    *process.after_local_success.lock().unwrap() = Some(Arc::new(move |spec, cancel| {
        if bare_args(spec).first() == Some(&"switch") && !once.swap(true, Ordering::SeqCst) {
            let source = spec.cwd.join(".git");
            let retained = spec.cwd.join(".git-retained");
            assert!(source
                .canonicalize()
                .unwrap()
                .starts_with(spec.cwd.canonicalize().unwrap()));
            fs::rename(&source, &retained).unwrap();
            copy_fixture_directory(&retained, &source);
            return Some(cancelled_command(cancel));
        }
        None
    }));
    let response = GithubService::new().handle(
        &ctx,
        &lifecycle_request(&m, "create", "feature/replaced-git", &reviewed),
        &params(&m, None),
    );
    assert_eq!(response.status, 503);
    assert_eq!(response.body["receipt"]["rollback"]["status"], "partial");
    assert!(response.body["receipt"]["rollback"]["errors"]
        .to_string()
        .contains("repository_identity_changed"));
    assert_eq!(
        fixture_git(root, &["branch", "--show-current"]),
        "feature/replaced-git"
    );
    assert_eq!(
        fs::read(root.join(".git/HEAD")).unwrap(),
        fs::read(root.join(".git-retained/HEAD")).unwrap()
    );
    assert!(root.join(".git/refs/heads/feature/replaced-git").is_file());
}
#[test]
fn rejected_push_from_divergent_attach_restores_only_owned_commit_and_legacy_index_state() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["switch", "-c", "feature/existing-attach"]);
    fs::write(root.join("target-only.txt"), "preexisting target history\n").unwrap();
    fixture_git(root, &["add", "--", "target-only.txt"]);
    fixture_git(
        root,
        &[
            "commit",
            "--quiet",
            "--no-verify",
            "-m",
            "Keep existing target commit",
        ],
    );
    let target = fixture_git(root, &["rev-parse", "HEAD"]);
    fixture_git(root, &["switch", "main"]);
    let original = fixture_git(root, &["rev-parse", "HEAD"]);
    let reviewed = stage_lifecycle(root);
    process.push_failure.store(true, Ordering::SeqCst);
    let response = GithubService::new().handle(
        &ctx,
        &lifecycle_request(&m, "attach", "feature/existing-attach", &reviewed),
        &params(&m, None),
    );
    assert_eq!(response.status, 409, "{}", response.body);
    assert_eq!(
        response.body["receipt"]["rollback"]["localRestoration"], "complete",
        "{}",
        response.body
    );
    assert_eq!(fixture_git(root, &["branch", "--show-current"]), "main");
    assert_eq!(
        fixture_git(root, &["rev-parse", "refs/heads/main"]),
        original
    );
    assert_eq!(
        fixture_git(root, &["rev-parse", "refs/heads/feature/existing-attach"]),
        target
    );
    assert_eq!(fixture_git(root, &["diff", "--cached", "--name-only"]), "");
    assert_eq!(
        fs::read_to_string(root.join("change.txt")).unwrap(),
        "reviewed staged bytes\n"
    );
}
fn external_index_case(during_prepare: bool) {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let index_path = root.join(".git/index");
    let external_index = fs::read(&index_path).unwrap();
    let expected = external_index.clone();
    let reviewed = stage_lifecycle(root);
    process.push_failure.store(true, Ordering::SeqCst);
    let once = Arc::new(AtomicBool::new(false));
    *process.before_command.lock().unwrap() = Some(Arc::new(move |spec, _| {
        let args = bare_args(spec);
        if args.first() == Some(&if during_prepare { "read-tree" } else { "push" })
            && !once.swap(true, Ordering::SeqCst)
        {
            fs::write(&index_path, &external_index).unwrap();
        }
        None
    }));
    let response = GithubService::new().handle(
        &ctx,
        &lifecycle_request(&m, "create", "feature/index-interference", &reviewed),
        &params(&m, None),
    );
    assert_eq!(response.status, 409, "{}", response.body);
    assert_eq!(
        response.body["receipt"]["rollback"]["localRestoration"], "partial",
        "{}",
        response.body
    );
    assert!(response.body["receipt"]["rollback"]["errors"]
        .to_string()
        .contains("index changed"));
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), expected);
    assert_eq!(
        fixture_git(root, &["branch", "--show-current"]),
        "feature/index-interference"
    );
    assert_eq!(
        fixture_git(root, &["rev-parse", "HEAD"]),
        response.body["receipt"]["commit"]["sha"]
    );
    assert!(!root.join(".git/index.lock").exists());
    assert_eq!(
        fs::read_to_string(root.join("change.txt")).unwrap(),
        "reviewed staged bytes\n"
    );
}
#[test]
fn external_postcommit_index_change_is_retained_with_conflict() {
    external_index_case(false)
}
#[test]
fn external_index_swap_during_private_read_tree_is_detected_before_publication() {
    external_index_case(true)
}
#[test]
fn private_remote_helper_reads_the_approved_object_store_without_network() {
    let (_t, ctx, m, _) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let oid = fixture_git(root, &["rev-parse", "HEAD"]);
    let req = request(&m, "GET", "pull-requests", &Value::Null);
    let output =
        transport::remote_git(&ctx, &req, root, &["cat-file", "-t", &oid], "octo/repo").unwrap();
    assert_eq!(output.exit_code, Some(0));
    assert_eq!(output.stdout.trim(), "commit");
}
#[test]
fn a_merge_goes_to_github_for_the_commit_that_was_on_screen() {
    let (_t, ctx, m, process) = fixture();
    let service = GithubService::default();
    let send = |body: Value| service.handle(&ctx, &request(&m, "POST", "pull-requests/4211", &body), &params(&m, Some("4211")));
    let seen = "a".repeat(40);
    let merged = send(json!({"action": "merge", "method": "squash", "headSha": seen}));
    assert_eq!(merged.status, 200, "{}", merged.body);
    assert_eq!(send(json!({"action": "merge", "method": "squash"})).status, 400);
    let calls = process.calls.lock().unwrap();
    let merges: Vec<_> = calls.iter().filter(|c| c.args.get(1).is_some_and(|s| s == "merge")).collect();
    assert_eq!(merges.len(), 1);
    assert!(merges[0].args.windows(2).any(|pair| pair[0] == "--match-head-commit" && pair[1] == *seen), "{:?}", merges[0].args);
}
#[test]
fn fast_forward_local_default_branch_updates_main_without_deleting_feature_branch() {
    let (_t, ctx, m, _) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let base_sha = fixture_git(root, &["rev-parse", "HEAD"]);
    fixture_git(root, &["checkout", "-b", "feature/merge-sync"]);
    fs::write(root.join("merged.txt"), "merged change\n").unwrap();
    fixture_git(root, &["add", "merged.txt"]);
    fixture_git(root, &["commit", "-m", "Add merged change"]);
    let merged_sha = fixture_git(root, &["rev-parse", "HEAD"]);
    // Simulate origin/main advancing to merged_sha after PR merge on GitHub.
    fixture_git(root, &["update-ref", "refs/remotes/origin/main", &merged_sha]);
    assert_eq!(fixture_git(root, &["rev-parse", "refs/heads/main"]), base_sha);

    let req = request(&m, "POST", "pull-requests/1", &json!({"action": "merge", "method": "merge"}));
    let sync = transport::fast_forward_local_default_branch(&ctx, &req, root, "main");
    assert_eq!(sync["synced"], true, "{sync}");
    assert_eq!(sync["defaultBranch"], "main");
    assert_eq!(fixture_git(root, &["rev-parse", "refs/heads/main"]), merged_sha);
    // Feature branch must remain intact (never deleted without explicit user consent).
    assert_eq!(fixture_git(root, &["branch", "--show-current"]), "feature/merge-sync");
}
#[test]
fn fast_forward_local_default_branch_refuses_diverged_main_without_force() {
    let (_t, ctx, m, _) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    // Create a local commit on main, and a different commit on origin/main.
    fixture_git(root, &["checkout", "-b", "feature/other"]);
    fs::write(root.join("remote.txt"), "remote\n").unwrap();
    fixture_git(root, &["add", "remote.txt"]);
    fixture_git(root, &["commit", "-m", "Remote main commit"]);
    let remote_sha = fixture_git(root, &["rev-parse", "HEAD"]);
    fixture_git(root, &["update-ref", "refs/remotes/origin/main", &remote_sha]);

    fixture_git(root, &["checkout", "main"]);
    fs::write(root.join("local.txt"), "local\n").unwrap();
    fixture_git(root, &["add", "local.txt"]);
    fixture_git(root, &["commit", "-m", "Local diverged commit"]);
    let local_sha = fixture_git(root, &["rev-parse", "HEAD"]);
    fixture_git(root, &["checkout", "feature/other"]);

    let req = request(&m, "POST", "pull-requests/1", &json!({"action": "merge", "method": "merge"}));
    let sync = transport::fast_forward_local_default_branch(&ctx, &req, root, "main");
    assert_eq!(sync["synced"], false, "{sync}");
    assert_eq!(sync["reason"], "diverged");
    assert_eq!(fixture_git(root, &["rev-parse", "refs/heads/main"]), local_sha);
}
