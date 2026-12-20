//! Opt-in, read-only GitHub proof. Never run by tests or without the explicit
//! isolated-profile/target inputs. The human performs the isolated login.
#[cfg(not(test))]
#[allow(dead_code)]
mod proof {
    use codevalanche_workspace_github::GithubService;
    use codevalanche_workspace_web_core::{Context, Params, ProjectsError, Request, SystemClock};
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use std::{collections::BTreeMap, sync::Mutex};
    // Reuse only local fixture helpers. Its #[test] functions are absent here,
    // and this entire module is absent when an example is compiled as a test.
    include!("fn6-github-native.rs");

    pub enum Failure {
        Config(&'static str),
        LoginRequired,
        Proof(&'static str),
    }
    type Result<T> = std::result::Result<T, Failure>;
    const REPOSITORY: &str = "Radovar-com/Codevalanche";

    fn required(name: &'static str) -> Result<String> {
        std::env::var(name)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .ok_or(Failure::Config(name))
    }
    fn physical(path: &Path, code: &'static str) -> Result<PathBuf> {
        codevalanche_projects::fs::assert_physical_directory(path)
            .map_err(|_| Failure::Config(code))?;
        path.canonicalize().map_err(|_| Failure::Config(code))
    }
    fn safe_env(home: &Path, temp: &Path) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        for key in [
            "PATH",
            "PATHEXT",
            "SYSTEMROOT",
            "WINDIR",
            "COMSPEC",
            "LANG",
            "LC_ALL",
            "NUMBER_OF_PROCESSORS",
        ] {
            if let Ok(value) = std::env::var(key) {
                env.insert(key.into(), value);
            }
        }
        for key in ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"] {
            env.insert(key.into(), home.to_string_lossy().into_owned());
        }
        for key in ["TEMP", "TMP", "TMPDIR"] {
            env.insert(key.into(), temp.to_string_lossy().into_owned());
        }
        env
    }
    fn git_prefix() -> Vec<String> {
        let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let mut args = vec![
            "--no-pager".into(),
            "--literal-pathspecs".into(),
            "--no-replace-objects".into(),
        ];
        for setting in [
            format!("core.hooksPath={null}"),
            "commit.gpgSign=false".into(),
            "credential.helper=".into(),
            "credential.interactive=false".into(),
            "core.askPass=false".into(),
            "core.fsmonitor=false".into(),
            "gc.auto=0".into(),
            "maintenance.auto=false".into(),
        ] {
            args.extend(["-c".into(), setting]);
        }
        args
    }
    struct ReadOnlyProcesses {
        gh: PathBuf,
        git: PathBuf,
        root: PathBuf,
        native_profile: PathBuf,
        token_digest: Vec<u8>,
        view_args: Vec<String>,
        gh_reads: std::sync::atomic::AtomicUsize,
        check_counts: Mutex<Vec<Value>>,
        refused: std::sync::atomic::AtomicUsize,
    }
    impl ReadOnlyProcesses {
        fn refuse<T>(&self) -> WebResult<T> {
            self.refused.fetch_add(1, Ordering::SeqCst);
            Err(ProjectsError::new(
                403,
                "live_proof_command_blocked",
                "The live proof permits only PR reads and its local fixture setup.",
            ))
        }
        fn local_setup_allowed(&self, spec: &CommandSpec) -> bool {
            let prefix = git_prefix();
            if !spec.args.starts_with(&prefix) {
                return false;
            }
            let args: Vec<&str> = spec.args[prefix.len()..]
                .iter()
                .map(String::as_str)
                .collect();
            match args.as_slice() {
                ["init", "--quiet", "--initial-branch=main"]
                | ["add", "--", "README.md"]
                | ["commit", "--quiet", "--no-verify", "--no-gpg-sign", "-m", "FN6 live watch fixture"] => {
                    true
                }
                ["config", "--file", ".git/config", key, value] => {
                    if codevalanche_projects::fs::checked_path(&self.root, ".git/config", true)
                        .is_err()
                    {
                        return false;
                    }
                    matches!(
                        (*key, *value),
                        ("user.name", "Sol")
                            | ("user.email", "sol@codevalanche.invalid")
                            | (
                                "remote.origin.url",
                                "https://github.com/Radovar-com/Codevalanche.git"
                            )
                    )
                }
                _ => false,
            }
        }
    }
    impl ProcessService for ReadOnlyProcesses {
        fn run(&self, spec: &CommandSpec, cancelled: &AtomicBool) -> WebResult<CommandOutput> {
            if spec.cwd.canonicalize().ok().as_ref() != Some(&self.root)
                || codevalanche_projects::fs::assert_physical_directory(&self.root).is_err()
            {
                return self.refuse();
            }
            if spec.program == self.gh {
                let private_config = spec.env.get("GH_CONFIG_DIR").map(PathBuf::from);
                let token = spec.env.get("GH_TOKEN").map(String::as_str).unwrap_or("");
                if spec.args != self.view_args
                    || private_config
                        .as_ref()
                        .is_none_or(|path| !path.starts_with(&self.native_profile))
                    || token.is_empty()
                    || &Sha256::digest(token.as_bytes())[..] != self.token_digest.as_slice()
                    || spec.env.contains_key("GITHUB_TOKEN")
                    || spec.env.get("GH_HOST").map(String::as_str) != Some("github.com")
                {
                    return self.refuse();
                }
                self.gh_reads.fetch_add(1, Ordering::SeqCst);
            } else if spec.program != self.git || !self.local_setup_allowed(spec) {
                return self.refuse();
            }
            let output = NativeProcessService.run(spec, cancelled)?;
            if spec.program == self.gh && output.exit_code == Some(0) {
                if let Ok(raw) = serde_json::from_str::<Value>(&output.stdout) {
                    if let Ok(detail) = codevalanche_github::model::detail(&raw) {
                        let checks = &detail["checks"];
                        self.check_counts.lock().unwrap().push(json!({"total":checks["total"],"passing":checks["passing"],"pending":checks["pending"],"failing":checks["failing"],"skipped":checks["skipped"]}));
                    }
                }
            }
            Ok(output)
        }
        fn spawn(&self, _: &CommandSpec, _: &Path) -> WebResult<Box<dyn RunningProcess>> {
            self.refuse()
        }
    }
    struct ForbiddenNode(Arc<std::sync::atomic::AtomicUsize>);
    impl NodeRuntimeProvider for ForbiddenNode {
        fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(ProjectsError::new(
                403,
                "live_proof_node_blocked",
                "The PR watch proof cannot run Node.",
            ))
        }
    }
    struct ForbiddenGeneration(Arc<std::sync::atomic::AtomicUsize>);
    impl TextGeneration for ForbiddenGeneration {
        fn generate(
            &self,
            _: &ProjectsContext,
            _: GenerationKind,
            _: &str,
            _: &str,
            _: &str,
            _: &AtomicBool,
        ) -> WebResult<GeneratedText> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(ProjectsError::new(
                403,
                "live_proof_generation_blocked",
                "The PR watch proof cannot start generation or agents.",
            ))
        }
    }
    fn local_git(
        processes: &ReadOnlyProcesses,
        env: &BTreeMap<String, String>,
        args: &[&str],
    ) -> Result<()> {
        let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let mut spec = CommandSpec::new(&processes.git, &processes.root);
        spec.env = env.clone();
        for (key, value) in [
            ("GIT_CONFIG_GLOBAL", null),
            ("GIT_CONFIG_SYSTEM", null),
            ("GIT_CONFIG_NOSYSTEM", "1"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_ATTR_NOSYSTEM", "1"),
        ] {
            spec.env.insert(key.into(), value.into());
        }
        spec.args = git_prefix();
        spec.args.extend(args.iter().map(|s| s.to_string()));
        let output = processes
            .run(&spec, &AtomicBool::new(false))
            .map_err(|_| Failure::Proof("FN6_LIVE_LOCAL_SETUP_FAILED"))?;
        if output.exit_code != Some(0) {
            return Err(Failure::Proof("FN6_LIVE_LOCAL_SETUP_FAILED"));
        }
        Ok(())
    }
    fn checked_watch(
        service: &GithubService,
        ctx: &Context,
        manifest: &Value,
        number: &str,
    ) -> Result<Value> {
        let deadline = Instant::now() + Duration::from_secs(45);
        loop {
            let req = request(
                manifest,
                "GET",
                &format!("pull-requests/{number}/watch"),
                &Value::Null,
            );
            let response = service.handle(ctx, &req, &params(manifest, Some(number)));
            if response.status != 200 {
                return Err(Failure::Proof("FN6_LIVE_WATCH_STATUS_FAILED"));
            }
            let watch = &response.body["watch"];
            if !watch["lastTickAt"].is_null() {
                if let Some(error) = watch["lastError"].as_str() {
                    return Err(if error.contains("provider_unauthenticated") {
                        Failure::LoginRequired
                    } else {
                        Failure::Proof("FN6_LIVE_PR_READ_FAILED")
                    });
                }
                if watch["active"] != true {
                    return Err(Failure::Proof("FN6_LIVE_PR_MUST_BE_OPEN"));
                }
                return Ok(watch.clone());
            }
            if Instant::now() >= deadline {
                return Err(Failure::Proof("FN6_LIVE_WATCH_DEADLINE"));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    pub fn run() -> Result<Value> {
        if std::env::var("FN6_RUN_LIVE_PR_WATCH").as_deref() != Ok("1") {
            return Err(Failure::Config("FN6_RUN_LIVE_PR_WATCH=1"));
        }
        let tools = physical(
            &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../.fn6-tools"),
            "FN6_TOOL_ROOT",
        )?;
        let gh_input = PathBuf::from(required("FN6_GH_EXECUTABLE")?);
        if !gh_input.is_absolute() {
            return Err(Failure::Config("FN6_GH_EXECUTABLE must be absolute"));
        }
        let gh = gh_input
            .canonicalize()
            .map_err(|_| Failure::Config("FN6_GH_EXECUTABLE"))?;
        if !gh.is_file() {
            return Err(Failure::Config("FN6_GH_EXECUTABLE"));
        }
        let profile_input = PathBuf::from(required("FN6_GH_PROFILE")?);
        let profile = physical(&profile_input, "FN6_GH_PROFILE")?;
        if profile == tools || !profile.starts_with(&tools) {
            return Err(Failure::Config(
                "FN6_GH_PROFILE must be beneath this worktree/.fn6-tools",
            ));
        }
        // An empty isolated profile must fail before gh can consult any OS
        // keyring fallback. The human sign-in uses --insecure-storage here.
        let hosts = codevalanche_projects::fs::checked_path(&profile, "hosts.yml", false)
            .map_err(|_| Failure::LoginRequired)?;
        if !hosts.is_file() {
            return Err(Failure::LoginRequired);
        }
        if required("FN6_LIVE_REPOSITORY")? != REPOSITORY {
            return Err(Failure::Config(
                "FN6_LIVE_REPOSITORY must be Radovar-com/Codevalanche",
            ));
        }
        let number = required("FN6_LIVE_PR_NUMBER")?;
        let number_value = number
            .parse::<u64>()
            .ok()
            .filter(|n| *n > 0 && number.len() <= 10 && n.to_string() == number)
            .ok_or(Failure::Config(
                "FN6_LIVE_PR_NUMBER must be explicit and positive",
            ))?;
        let _target = required("CARGO_TARGET_DIR")?;
        let temporary_root = tools.join("tmp");
        fs::create_dir_all(&temporary_root)
            .map_err(|_| Failure::Proof("FN6_LIVE_TEMP_UNAVAILABLE"))?;
        let temporary_root = physical(&temporary_root, "FN6_LIVE_TEMP_UNAVAILABLE")?;
        let temp = tempfile::Builder::new()
            .prefix("fn6-live-pr-watch-")
            .tempdir_in(&temporary_root)
            .map_err(|_| Failure::Proof("FN6_LIVE_TEMP_UNAVAILABLE"))?;
        let home = temp.path().join("home");
        let root = home.join("repo");
        let native_profile = temp.path().join("native-profile");
        for directory in [&home, &root, &native_profile] {
            fs::create_dir(directory).map_err(|_| Failure::Proof("FN6_LIVE_TEMP_UNAVAILABLE"))?;
        }
        let root = physical(&root, "FN6_LIVE_LOCAL_ROOT")?;
        if !root.starts_with(&temporary_root) {
            return Err(Failure::Proof("FN6_LIVE_LOCAL_ROOT"));
        }
        let env = safe_env(&home, temp.path());
        // This is the sole caller-owned credential extraction, from the exact
        // isolated profile the human populated. stdout is memory-only.
        let mut auth = CommandSpec::new(&gh, temp.path());
        auth.env = env.clone();
        auth.env.insert(
            "GH_CONFIG_DIR".into(),
            profile.to_string_lossy().into_owned(),
        );
        for (key, value) in [
            ("GH_HOST", "github.com"),
            ("GH_PROMPT_DISABLED", "1"),
            ("GH_NO_UPDATE_NOTIFIER", "1"),
            ("GH_PAGER", "cat"),
            ("NO_COLOR", "1"),
        ] {
            auth.env.insert(key.into(), value.into());
        }
        auth.args = vec![
            "auth".into(),
            "token".into(),
            "--hostname".into(),
            "github.com".into(),
        ];
        auth.timeout_ms = 10000;
        auth.max_output = 65536;
        let auth_output = NativeProcessService
            .run(&auth, &AtomicBool::new(false))
            .map_err(|_| Failure::LoginRequired)?;
        let token = auth_output.stdout.trim().to_owned();
        if auth_output.exit_code != Some(0)
            || token.is_empty()
            || token.len() > 8192
            || token.chars().any(char::is_whitespace)
            || token.contains('\0')
        {
            return Err(Failure::LoginRequired);
        }
        let started = SystemClock.now();
        let processes = Arc::new(ReadOnlyProcesses {
            gh: gh.clone(),
            git: git_exe(),
            root: root.clone(),
            native_profile: native_profile.clone(),
            token_digest: Sha256::digest(token.as_bytes()).to_vec(),
            view_args: codevalanche_github::model::view_args(&json!(number_value))
                .map_err(|_| Failure::Config("FN6_LIVE_PR_NUMBER"))?,
            gh_reads: Default::default(),
            check_counts: Default::default(),
            refused: Default::default(),
        });
        local_git(
            &processes,
            &env,
            &["init", "--quiet", "--initial-branch=main"],
        )?;
        local_git(
            &processes,
            &env,
            &["config", "--file", ".git/config", "user.name", "Sol"],
        )?;
        local_git(
            &processes,
            &env,
            &[
                "config",
                "--file",
                ".git/config",
                "user.email",
                "sol@codevalanche.invalid",
            ],
        )?;
        local_git(
            &processes,
            &env,
            &[
                "config",
                "--file",
                ".git/config",
                "remote.origin.url",
                "https://github.com/Radovar-com/Codevalanche.git",
            ],
        )?;
        fs::write(
            root.join("README.md"),
            "Synthetic local FN6 read-only PR watch fixture.\n",
        )
        .map_err(|_| Failure::Proof("FN6_LIVE_LOCAL_SETUP_FAILED"))?;
        local_git(&processes, &env, &["add", "--", "README.md"])?;
        local_git(
            &processes,
            &env,
            &[
                "commit",
                "--quiet",
                "--no-verify",
                "--no-gpg-sign",
                "-m",
                "FN6 live watch fixture",
            ],
        )?;
        let projects = ProjectsContext {
            storage_root: temp.path().join("storage"),
            profile_dir: native_profile.clone(),
            home_dir: home.clone(),
            tenant_id: "fn6-live-proof".into(),
            owner_id: "sol-live-proof".into(),
            now: started.clone(),
            authorization: None,
        };
        let manifest=codevalanche_projects::registry::handle(&projects,"POST",None,&BTreeMap::new(),&json!({"name":"FN6 native read-only GitHub proof","rootDir":root,"fidelityMode":"close"})).map_err(|_|Failure::Proof("FN6_LIVE_PROJECT_REGISTRATION_FAILED"))?["workspace"].clone();
        fs::write(native_profile.join("settings.json"),json!({"git":{"watchAndFixPullRequests":true,"autoMergeWhenReady":false,"pullRequestMergeMethod":"merge"}}).to_string()).map_err(|_|Failure::Proof("FN6_LIVE_LOCAL_SETUP_FAILED"))?;
        let node_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let model_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ctx = Context {
            projects,
            processes: processes.clone(),
            nodes: Arc::new(ForbiddenNode(node_calls.clone())),
            github: Some(GithubAccess {
                executable: gh,
                token,
            }),
            git_executable: processes.git.clone(),
            secrets: None,
            environment: env,
            locale: "en".into(),
            desktop_launch_token: "fn6-live-synthetic".into(),
            github_import_root: None,
            root_guard: Arc::new(Guard),
            clock: Arc::new(SystemClock),
            generation: Arc::new(ForbiddenGeneration(model_calls.clone())),
            default_model_id: None,
        };
        let service = GithubService::new();
        let start_req = request(
            &manifest,
            "POST",
            &format!("pull-requests/{number}/watch"),
            &json!({"action":"start"}),
        );
        if service
            .handle(&ctx, &start_req, &params(&manifest, Some(&number)))
            .status
            != 200
        {
            return Err(Failure::Proof("FN6_LIVE_WATCH_START_FAILED"));
        }
        let first = checked_watch(&service, &ctx, &manifest, &number)?;
        let kept_path = native_profile.join("pull-request-watches.json");
        let kept =
            fs::read(&kept_path).map_err(|_| Failure::Proof("FN6_LIVE_PERSISTENCE_FAILED"))?;
        service
            .suspend_watches(&ctx)
            .map_err(|_| Failure::Proof("FN6_LIVE_SUSPEND_FAILED"))?;
        if fs::read(&kept_path).ok().as_deref() != Some(kept.as_slice()) {
            return Err(Failure::Proof("FN6_LIVE_SUSPEND_CHANGED_KEPT_WATCHES"));
        }
        drop(service);
        let restored_service = GithubService::new();
        restored_service
            .resume_watches(&ctx)
            .map_err(|_| Failure::Proof("FN6_LIVE_RESTORE_FAILED"))?;
        let restored = checked_watch(&restored_service, &ctx, &manifest, &number)?;
        if !restored["history"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|row| row["action"] == "started" && row["reason"] == "restored")
        {
            return Err(Failure::Proof("FN6_LIVE_RESTORE_FAILED"));
        }
        let stopped = restored_service.handle(
            &ctx,
            &request(
                &manifest,
                "POST",
                &format!("pull-requests/{number}/watch"),
                &json!({"action":"stop"}),
            ),
            &params(&manifest, Some(&number)),
        );
        if stopped.status != 200 || stopped.body["watch"]["active"] != false {
            return Err(Failure::Proof("FN6_LIVE_STOP_FAILED"));
        }
        restored_service
            .suspend_watches(&ctx)
            .map_err(|_| Failure::Proof("FN6_LIVE_SUSPEND_FAILED"))?;
        let document = fs::read_to_string(&kept_path)
            .map_err(|_| Failure::Proof("FN6_LIVE_STOP_NOT_PERSISTED"))?;
        if codevalanche_github::watch::read_document(&document)["entries"] != json!([])
            || node_calls.load(Ordering::SeqCst) != 0
            || model_calls.load(Ordering::SeqCst) != 0
            || processes.refused.load(Ordering::SeqCst) != 0
            || processes.gh_reads.load(Ordering::SeqCst) < 2
            || processes.check_counts.lock().unwrap().len() < 2
        {
            return Err(Failure::Proof("FN6_LIVE_GUARD_ASSERTION_FAILED"));
        }
        let counts = processes.check_counts.lock().unwrap();
        Ok(
            json!({"repository":REPOSITORY,"pullRequestNumber":number_value,"startedAt":started,"firstCheckedAt":first["lastTickAt"],"restoredCheckedAt":restored["lastTickAt"],"finishedAt":ctx.now(),"checkCounts":{"nativeGhReads":processes.gh_reads.load(Ordering::SeqCst),"first":counts.first(),"restored":counts.last()},"restored":true,"stopped":true}),
        )
    }
}

#[cfg(not(test))]
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    match std::panic::catch_unwind(proof::run) {
        Ok(Ok(summary)) => println!("{summary}"),
        Ok(Err(proof::Failure::LoginRequired)) => {
            eprintln!("FN6_LIVE_LOGIN_REQUIRED");
            std::process::exit(2)
        }
        Ok(Err(proof::Failure::Config(name))) => {
            eprintln!("FN6_LIVE_CONFIG_REQUIRED: {name}");
            std::process::exit(1)
        }
        Ok(Err(proof::Failure::Proof(code))) => {
            eprintln!("{code}");
            std::process::exit(1)
        }
        Err(_) => {
            eprintln!("FN6_LIVE_PROOF_FAILED");
            std::process::exit(1)
        }
    }
}
#[cfg(test)]
fn main() {}
