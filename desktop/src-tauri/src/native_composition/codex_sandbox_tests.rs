//! Replays Node's Codex elevated Windows sandbox (the retired sandbox oracle)
//! through FN-7's sandbox domain and this owner's run half, then drives the
//! real adapter session against a fake `codex app-server`.
use super::*;
use codevalanche_desktop_domain_api::local_host::sandbox::SandboxDomain;
use std::collections::VecDeque;

#[test]
fn full_access_never_probes_or_shares_windows_sandbox_setup() {
    for generated in [false, true] {
        assert!(resolve_thread_config(
            Some(":danger-full-access"), true, Path::new("/fixture/run"),
            &|_| panic!("Full must not probe sandbox metadata"),
        ).is_none());
        assert_eq!(run_thread_config(
            Some(":danger-full-access"), || panic!("Full must not resolve the sandbox environment"), generated, Path::new("/fixture/run"),
        ), json!({}));
    }
}

#[test]
fn codex_auxiliary_sandbox_probe_writes_in_the_run_home_without_sharing() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let temp = tempfile::tempdir_in(root).unwrap();
    let terminal = temp.path().join("terminal");
    let run = temp.path().join("app");
    for home in [&terminal, &run] {
        std::fs::create_dir(home).unwrap();
    }
    let sentinel = terminal.join("metadata");
    std::fs::write(&sentinel, b"terminal sentinel").unwrap();
    let before = std::fs::metadata(&sentinel).unwrap().modified().unwrap();
    let result = resolve_thread_config(
        None, true, &run,
        &|home| {
            std::fs::write(home.join("metadata"), b"readiness fixture").unwrap();
            Ok(true)
        },
    );
    assert_eq!(result, Some(elevated_thread_config()));
    assert_eq!(std::fs::read(run.join("metadata")).unwrap(), b"readiness fixture");
    assert_eq!(std::fs::read(&sentinel).unwrap(), b"terminal sentinel");
    assert_eq!(std::fs::metadata(&sentinel).unwrap().modified().unwrap(), before);
}

#[cfg(windows)]
#[test]
fn codex_auxiliary_sandbox_settings_bind_an_app_home_with_legacy_environment() {
    let root = dunce::canonicalize(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")).unwrap();
    let temp = tempfile::tempdir_in(root).unwrap();
    let terminal = temp.path().join("terminal");
    let app_data = temp.path().join("app-data");
    std::fs::create_dir(&terminal).unwrap();
    let sentinel = terminal.join("setup");
    std::fs::write(&sentinel, b"terminal setup").unwrap();
    let before = std::fs::metadata(&sentinel).unwrap().modified().unwrap();
    let ctx = ai_context(&BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), app_data.display().to_string()),
        ("codex_home".into(), terminal.display().to_string()),
        ("CODEX_HOME".into(), terminal.display().to_string()),
        ("USERPROFILE".into(), terminal.display().to_string()),
    ])).unwrap();
    let binding = settings_binding(&ctx, temp.path().join("fixture-codex.exe")).unwrap();
    let home = Path::new(binding.env.get("CODEX_HOME").unwrap());
    assert_eq!(home, app_data.join("providers/codex-subscription"));
    assert_eq!(Path::new(&binding.env["CODEVALANCHE_DESKTOP_CODEX_HOME"]), home);
    assert_eq!(binding.cwd, app_data);
    assert!(!binding.env.contains_key("codex_home"));
    std::fs::write(home.join("setup"), b"app setup fixture").unwrap();
    assert_eq!(std::fs::read(home.join("setup")).unwrap(), b"app setup fixture");
    assert_eq!(std::fs::read(&sentinel).unwrap(), b"terminal setup");
    assert_eq!(std::fs::metadata(&sentinel).unwrap().modified().unwrap(), before);
}

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fn7-sandbox/sandbox-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// A metadata session answering from the oracle's script, as its fake child does.
struct Scripted {
    script: Value,
    replies: HashMap<String, VecDeque<Value>>,
    queued: VecDeque<Notification>,
    frames: Arc<Mutex<Vec<Value>>>,
    next_id: u64,
    closed: bool,
    before_notification: Option<Arc<dyn Fn() + Send + Sync>>,
}
impl Scripted {
    fn notes(&mut self, key: &str, method: &str) {
        for note in self.script[key][method].as_array().into_iter().flatten() {
            self.queued.push_back(Notification { method: note["method"].as_str().unwrap().into(), params: note["params"].clone() });
        }
    }
}
impl MetadataSession for Scripted {
    fn request(&mut self, method: &str, params: Option<Value>, _: Instant) -> Result<Value, String> {
        if self.closed {
            return Err("process_failed".into());
        }
        let mut frame = json!({"id": self.next_id, "method": method});
        self.next_id += 1;
        if let Some(params) = params {
            frame["params"] = params;
        }
        self.frames.lock().unwrap().push(frame);
        self.notes("before", method);
        let reply = self
            .replies
            .get_mut(method)
            .and_then(VecDeque::pop_front)
            .unwrap_or_else(|| json!({"error": {"code": -32601, "message": "unscripted"}}));
        if reply["exit"] == true {
            self.closed = true;
            return Err("process_failed".into());
        }
        if reply["silent"] == true {
            return Err("timeout".into());
        }
        if reply.get("error").is_some() {
            return Err("request_failed".into());
        }
        self.notes("after", method);
        Ok(reply["result"].clone())
    }
    fn notify(&mut self, method: &str, _: Option<Value>) -> Result<(), String> {
        if self.closed {
            return Err("process_failed".into());
        }
        self.frames.lock().unwrap().push(json!({"method": method}));
        Ok(())
    }
    fn next_notification(&mut self, _: Instant) -> Result<Notification, String> {
        if let Some(wait) = self.before_notification.take() {
            wait();
        }
        // A CLI that went away after starting sends nothing more.
        self.queued.pop_front().ok_or_else(|| "process_failed".to_string())
    }
    fn dispose(&mut self) {
        self.closed = true;
    }
}

#[derive(Default)]
struct Factory {
    script: Value,
    frames: Arc<Mutex<Vec<Value>>>,
    expected_home: Option<PathBuf>,
    before_notification: Option<Arc<dyn Fn() + Send + Sync>>,
}
impl MetadataSessionFactory for Factory {
    fn open(&self, options: SessionOptions) -> Result<Box<dyn MetadataSession>, String> {
        assert_eq!(options.purpose, SessionPurpose::Metadata);
        assert!(!options.install_apply_patch_shim);
        if let Some(home) = &self.expected_home {
            for name in ["CODEX_HOME", "CODEVALANCHE_DESKTOP_CODEX_HOME"] {
                assert_eq!(Path::new(&options.binding.env[name]), home);
            }
        }
        let replies = self.script["replies"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(method, rows)| (method.clone(), rows.as_array().unwrap().iter().cloned().collect()))
            .collect();
        Ok(Box::new(Scripted {
            script: self.script.clone(),
            replies,
            queued: VecDeque::new(),
            frames: self.frames.clone(),
            next_id: 1,
            closed: false,
            before_notification: self.before_notification.clone(),
        }))
    }
}
struct Person(Option<Result<(), ()>>);
impl PersonalCodexBinding for Person {
    fn bind(&self) -> Result<Option<MetadataBinding>, String> {
        match self.0 {
            None => Ok(None),
            Some(Err(())) => Err("prepare_failed".into()),
            Some(Ok(())) => Ok(Some(MetadataBinding {
                executable: "/fixture/codex".into(),
                cwd: "/fixture".into(),
                env: [("CODEX_HOME".to_owned(), "/fixture/home".to_owned())].into(),
            })),
        }
    }
}
#[derive(Default)]
struct Count(Mutex<usize>);
impl SandboxCacheInvalidator for Count {
    fn invalidate(&self) {
        *self.0.lock().unwrap() += 1;
    }
}

fn domain_reply(script: &Value, setup: bool) -> (u16, Value, Vec<Value>, usize) {
    let frames = Arc::new(Mutex::new(Vec::new()));
    let factory = Factory { script: script.clone(), frames: frames.clone(), ..Factory::default() };
    let cache = Count::default();
    let person = Person(Some(Ok(())));
    let domain = SandboxDomain { binding: &person, factory: &factory, cache: &cache, client_version: "9.9.9" };
    let reply = if setup { domain.post(br#"{"action":"setup"}"#) } else { domain.get() };
    let mut frames = frames.lock().unwrap().clone();
    for frame in &mut frames {
        if frame["method"] == "initialize" {
            frame["params"]["clientInfo"]["version"] = json!("<version>");
        }
    }
    let invalidated = *cache.0.lock().unwrap();
    (reply.status, serde_json::from_slice(reply.body_bytes()).unwrap(), frames, invalidated)
}

#[cfg(windows)]
fn f7_api_key_fixture() -> (tempfile::TempDir, codevalanche_ai_connections::Context) {
    use codevalanche_ai_connections::{
        Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
    };

    struct Offline;
    impl HttpTransport for Offline {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("the configuration probe must stay offline");
        }
    }
    impl SecretCustody for Offline {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { panic!("no secret storage") }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { panic!("no secret storage") }
    }

    let scratch = std::env::var_os("FN3_TEST_ROOT").expect("synthetic test root");
    let temp = tempfile::tempdir_in(scratch).unwrap();
    let app = temp.path().join("app");
    let os_home = temp.path().join("fixture-user");
    std::fs::create_dir(&app).unwrap();
    std::fs::create_dir(&os_home).unwrap();
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), app.display().to_string()),
        ("HOME".into(), os_home.display().to_string()),
        ("USERPROFILE".into(), os_home.display().to_string()),
        ("OPENAI_API_KEY".into(), "fixture-inert-key".into()),
    ]);
    let ctx = Context::new(app, env, 0, Arc::new(Offline), Arc::new(Offline)).unwrap();
    (temp, ctx)
}

#[cfg(windows)]
fn f7_api_key_admit(ctx: &codevalanche_ai_connections::Context) -> BTreeMap<String, String> {
    use codevalanche_ai_connections::connections_runtime::RuntimeAuthority;
    f7_api_key_admit_for(ctx, "codevalanche-secret://openai", Arc::new(RuntimeAuthority::new()))
}

#[cfg(windows)]
fn f7_api_key_admit_for(
    ctx: &codevalanche_ai_connections::Context,
    connection_id: &str,
    connections: Arc<codevalanche_ai_connections::connections_runtime::RuntimeAuthority>,
) -> BTreeMap<String, String> {
    use codevalanche_agent_runtime::{
        ports::ModelChoice,
        provider_routes::{engine, launch::LaunchInput, managed},
    };

    let choice = ModelChoice {
        harness_id: "codex".into(),
        driver_id: "openai".into(),
        connection_id: connection_id.into(),
        model_id: "fixture-model".into(),
    };
    let input = LaunchInput {
        ctx, raw_env: &ctx.env, choice: &choice,
        connections, cache_authority: None,
        workspace_id: "fixture-workspace", conversation_id: "fixture-conversation",
        run_id: "fixture-run", request: &Value::Null, projects: None,
        starter: Arc::new(engine::AdoptOnly), cancelled: &|| false, notice: None,
    };
    managed::api_key_launch(&input).unwrap().0
}

#[cfg(windows)]
#[test]
fn f7_api_key_reuses_its_native_elevated_configuration() {
    let (temp, ctx) = f7_api_key_fixture();
    let app = &ctx.user_data;
    let executable = temp.path().join("inert-codex.exe");
    std::fs::write(&executable, b"metadata fixture, never executed").unwrap();
    let cache = ProbeCache::default();
    let queried_homes = std::cell::RefCell::new(Vec::new());
    let compose = |env: &BTreeMap<String, String>| {
        let run_home = Path::new(codex_home::env_home(env).unwrap());
        process::validate_codex_auxiliary_home(app, run_home).unwrap();
        resolve_thread_config(Some(":workspace"), true, run_home, &|probed| {
            assert_eq!(probed, run_home);
            Ok(cache.probe(&executable, "fixture", probed, &|| {
                queried_homes.borrow_mut().push(probed.to_owned());
                let text = std::fs::read_to_string(probed.join("config.toml")).unwrap();
                let mode = text.lines().any(|line| line == "sandbox = \"elevated\"").then_some("elevated");
                let script = json!({"replies": {
                    "initialize": [{"result": {}}],
                    "config/read": [{"result": {"config": {"windows": {"sandbox": mode}}}}],
                    "windowsSandbox/readiness": [{"result": {"status": "ready"}}]
                }});
                let (status, body, frames, _) = domain_reply(&script, false);
                assert_eq!(status, 200);
                assert_eq!(body["ok"], true);
                assert!(frames.iter().any(|frame| frame["method"] == "windowsSandbox/readiness"));
                Ok(body["status"]["state"] == "ready")
            }))
        }).unwrap_or_else(|| json!({}))
    };
    let prepare_fixture = |home: &Path, config: &str| {
        for [folder, marker] in SETUP_FILES {
            std::fs::create_dir(home.join(folder)).unwrap();
            std::fs::write(home.join(folder).join(marker), b"fixture only").unwrap();
        }
        std::fs::write(
            home.join("config.toml"),
            format!("{config}\n[windows]\nsandbox = \"elevated\"\n"),
        ).unwrap();
    };
    let own = app.join("providers").join("codex-subscription");
    std::fs::create_dir_all(&own).unwrap();
    prepare_fixture(&own, "");
    let mut own_env = ctx.env.clone();
    codex_home::set_write_home(&mut own_env, &own).unwrap();
    assert_eq!(compose(&own_env), elevated_thread_config());

    let first = f7_api_key_admit(&ctx);
    let home = Path::new(first.get("CODEX_HOME").unwrap());
    assert!(home.starts_with(app.join("codex-api-key-homes")));
    let first_config = compose(&first);
    assert_eq!(first_config, json!({}), "only the subscription home has setup");
    assert_eq!(queried_homes.borrow().as_slice(), &[own]);
    println!("first use: subscription fixture ready; API-key configuration {first_config}; no API-key readiness request");

    let config = std::fs::read_to_string(home.join("config.toml")).unwrap();
    prepare_fixture(home, &config);
    assert_eq!(compose(&first), elevated_thread_config(), "the prepared home composes elevated");

    let second = f7_api_key_admit(&ctx);
    assert_eq!(second.get("CODEX_HOME"), first.get("CODEX_HOME"));
    let prepared_config = compose(&second);
    println!("prepared API-key home: thread configuration {prepared_config}");
    assert_eq!(prepared_config, elevated_thread_config(), "API-key admission must retain the native setting");
}

#[cfg(windows)]
#[test]
fn f7_api_key_setup_outcomes_do_not_compose_elevated_before_readiness() {
    use std::{sync::mpsc, thread, time::Duration};

    struct ApiHome(MetadataBinding);
    impl PersonalCodexBinding for ApiHome {
        fn bind(&self) -> Result<Option<MetadataBinding>, String> {
            Ok(Some(self.0.clone()))
        }
    }

    let (temp, ctx) = f7_api_key_fixture();
    let env = f7_api_key_admit(&ctx);
    let home = dunce::canonicalize(codex_home::env_home(&env).unwrap()).unwrap();
    let api_root = dunce::canonicalize(ctx.user_data.join("codex-api-key-homes")).unwrap();
    assert!(home.starts_with(api_root));
    let executable = temp.path().join("inert-codex.exe");
    std::fs::write(&executable, b"metadata fixture, never executed").unwrap();
    let binding = ApiHome(metadata_binding(&ctx, executable.clone(), &home, temp.path().to_owned()).unwrap());
    let cache = Count::default();
    let vectors = vectors();
    let status = vectors["status"].as_array().unwrap().iter()
        .find(|row| row["name"] == "no windows section").unwrap();
    let read_factory = Factory {
        script: status["script"].clone(),
        expected_home: Some(home.clone()),
        ..Factory::default()
    };
    let read = SandboxDomain { binding: &binding, factory: &read_factory, cache: &cache, client_version: "9.9.9" };
    let probe = ProbeCache::default();
    let observe = |label: &str| {
        let reply = read.get();
        let body: Value = serde_json::from_slice(reply.body_bytes()).unwrap();
        assert_eq!((reply.status, &body), (200, &status["body"]));
        let frame_count = read_factory.frames.lock().unwrap().len();
        let overlay = resolve_thread_config(Some(":workspace"), true, &home, &|run_home| {
            assert_eq!(run_home, home.as_path());
            Ok(probe.probe(&executable, "fixture", run_home, &|| {
                panic!("the fresh API-key home has no setup files to probe");
            }))
        }).unwrap_or_else(|| json!({}));
        assert_eq!(overlay, json!({}));
        assert_eq!(read_factory.frames.lock().unwrap().len(), frame_count);
        println!("{label}: ApiHome={} GET={body} threadConfig={overlay}", home.display());
    };

    for name in ["UAC declined", "failed without a reason", "not started"] {
        let scenario = vectors["setup"].as_array().unwrap().iter()
            .find(|row| row["name"] == name).unwrap();
        let mut factory = Factory {
            script: scenario["script"].clone(),
            expected_home: Some(home.clone()),
            ..Factory::default()
        };
        let (waiting, entered) = mpsc::channel();
        let (release, resume) = mpsc::channel::<()>();
        let resume = Mutex::new(resume);
        if name == "UAC declined" {
            factory.before_notification = Some(Arc::new(move || {
                waiting.send(()).unwrap();
                resume.lock().unwrap().recv_timeout(Duration::from_secs(10)).unwrap();
            }));
        }
        let domain = SandboxDomain { binding: &binding, factory: &factory, cache: &cache, client_version: "9.9.9" };
        let setup = || domain.post(br#"{"action":"setup"}"#);
        let reply = if name == "UAC declined" {
            thread::scope(|scope| {
                let post = scope.spawn(setup);
                entered.recv_timeout(Duration::from_secs(10)).unwrap();
                assert!(!post.is_finished(), "POST is still waiting for setupCompleted");
                println!("pending: setupStart started=true; POST has no response yet");
                observe("pending");
                release.send(()).unwrap();
                post.join().unwrap()
            })
        } else {
            setup()
        };
        let body: Value = serde_json::from_slice(reply.body_bytes()).unwrap();
        assert_eq!((reply.status, &body), (200, &scenario["body"]));
        let frames = factory.frames.lock().unwrap();
        assert_eq!(frames.len(), 3, "failed setup cannot report a final ready status");
        assert_eq!(frames[2]["method"], "windowsSandbox/setupStart");
        assert_eq!(frames[2]["params"], json!({"mode":"elevated"}));
        println!("{name}: ApiHome={} POST={body}", home.display());
        observe(name);
    }
}

#[cfg(windows)]
#[test]
fn f7_api_key_settings_targets_two_saved_profiles_and_leaves_send_passive() {
    use codevalanche_agent_runtime::provider_routes::managed::codex_api_key_scope;
    use codevalanche_ai_connections::{connections_runtime::RuntimeAuthority, Context};
    use codevalanche_desktop_domain_api::{Context as RequestContext, Request, Router};

    struct SettingsFixture {
        ctx: Context,
        executable: PathBuf,
        authority: Arc<RuntimeAuthority>,
    }
    impl PersonalCodexBinding for SettingsFixture {
        fn bind(&self) -> Result<Option<MetadataBinding>, String> {
            settings_binding(&self.ctx, self.executable.clone()).map(Some)
        }

        fn bind_api_key(&self, connection_id: &str, prepare: bool) -> Result<Option<MetadataBinding>, String> {
            api_key_settings_binding(&self.ctx, self.executable.clone(), &self.authority, connection_id, prepare).map(Some)
        }
    }

    let (temp, ctx) = f7_api_key_fixture();
    let authority = Arc::new(RuntimeAuthority::new());
    let ids = ["cvconn_00000001-0000-4000-8000-000000000001", "cvconn_00000002-0000-4000-8000-000000000002"];
    let keys = ["fixture-inert-key-a", "fixture-inert-key-b"];
    let challenge = authority.apply(&json!({"operation":"challenge"}));
    let profiles: Vec<_> = ids.iter().zip(keys).map(|(id, key)| json!({
        "connectionId": id, "providerId": "openai", "credentialValue": key, "runConfig": {},
        "activation": {"activationId": id, "connectionId": id, "configRevision":1,
            "credentialRef":{"credentialId":id,"version":"v1"}, "storeEpoch":"fixture-epoch",
            "policyId":"codevalanche-api-key", "policyRevision":1, "enabledForNewRuns":true}
    })).collect();
    assert_eq!(authority.apply(&json!({"operation":"snapshot", "incarnationId":challenge["incarnationId"],
        "storeEpoch":"fixture-epoch", "storeRevision":1,"legacyDefaults":{},"connections":profiles}))["ok"], true);
    let root = ctx.user_data.join("codex-api-key-homes");
    let homes = std::array::from_fn::<_, 2, _>(|index| {
        let lease = authority.capture(ids[index], "openai").unwrap().unwrap();
        root.join(codex_api_key_scope(&lease, keys[index]))
    });
    assert_ne!(homes[0], homes[1]);
    assert!(homes.iter().all(|home| !home.exists()));
    let source = Arc::new(SettingsFixture { ctx, executable: temp.path().join("inert-codex.exe"), authority });
    let values = vectors();
    let case = |section: &str, name: &str| &values[section].as_array().unwrap().iter()
        .find(|case| case["name"] == name).unwrap()["script"];
    let dispatch = |connection_id: Option<&str>, method: &str, factory: Arc<Factory>| {
        let mut router = Router::new();
        router.bind_sandbox(source.clone(), factory, Arc::new(Count::default()), "9.9.9".into());
        router.dispatch(&Request {
            method: method.into(),
            path: "/api/codevalanche-desktop/codex/windows-sandbox".into(),
            body: if method == "POST" { r#"{"action":"setup"}"#.into() } else { String::new() },
            query: connection_id.into_iter().map(|id| ("connectionId".into(), id.into())).collect(),
            headers: Default::default(),
            now_ms: 0,
        }, &RequestContext {
            tenant_id: "local-dev".into(), session_id: "admitted".into(), user_id: "owner".into(), source: "local-owner".into(),
        }).unwrap().unwrap()
    };
    let factory_for = |home: &Path, script: &Value| Arc::new(Factory {
        expected_home: Some(home.to_owned()), script: script.clone(), ..Factory::default()
    });
    for (id, home) in ids.into_iter().zip(&homes) {
        let read = factory_for(home, case("status", "no windows section"));
        let reply = dispatch(Some(id), "GET", read.clone());
        assert_eq!(reply.body["status"]["state"], "setupNeeded");
        assert!(!read.frames.lock().unwrap().iter().any(|frame| frame["method"] == "windowsSandbox/setupStart"));
    }
    let account = source.ctx.user_data.join("providers/codex-subscription");
    let account_read = factory_for(&account, case("status", "no windows section"));
    assert_eq!(dispatch(None, "GET", account_read).body["status"]["state"], "setupNeeded");

    for (name, error) in [("UAC declined", "The operation was canceled by the user."), ("failed without a reason", "setup_failed")] {
        let setup = factory_for(&homes[0], case("setup", name));
        assert_eq!(dispatch(Some(ids[0]), "POST", setup).body, json!({"ok":false,"error":error}));
    }
    let mut success = Factory {
        expected_home: Some(homes[0].clone()),
        script: case("setup", "set up").clone(),
        ..Factory::default()
    };
    let prepared = homes[0].clone();
    success.before_notification = Some(Arc::new(move || {
        use std::io::Write;
        let mut config = std::fs::OpenOptions::new().append(true).open(prepared.join("config.toml")).unwrap();
        writeln!(config, "\n[windows]\nsandbox = \"elevated\"").unwrap();
        for [folder, marker] in SETUP_FILES {
            std::fs::create_dir(prepared.join(folder)).unwrap();
            std::fs::write(prepared.join(folder).join(marker), b"fixture only").unwrap();
        }
    }));
    assert_eq!(dispatch(Some(ids[0]), "POST", Arc::new(success)).body["status"]["state"], "ready");
    let a = f7_api_key_admit_for(&source.ctx, ids[0], source.authority.clone());
    let b = f7_api_key_admit_for(&source.ctx, ids[1], source.authority.clone());
    assert_eq!(Path::new(&a["CODEX_HOME"]), homes[0]);
    assert_eq!(Path::new(&b["CODEX_HOME"]), homes[1]);
    assert!(codex_home::config_selects_elevated_sandbox(&homes[0].join("config.toml")));
    assert!(!codex_home::config_selects_elevated_sandbox(&homes[1].join("config.toml")));
    assert!(SETUP_FILES.iter().all(|[folder, marker]| !homes[1].join(folder).join(marker).exists()));
    println!("Settings bound A and B to distinct generated homes; only A was prepared and Send retained A's mode");
}

#[test]
fn the_route_answers_without_a_person_s_codex_as_node_does() {
    let factory = Factory { script: json!({"replies": {}}), ..Factory::default() };
    let cache = Count::default();
    for (person, get, post) in [
        (Person(None), json!({"ok": true, "supported": false}), (409, json!({"ok": false, "error": "unsupported_platform"}))),
        (Person(Some(Err(()))), json!({"ok": false, "supported": true, "error": "status_unavailable"}), (200, json!({"ok": false, "error": "setup_failed"}))),
    ] {
        let domain = SandboxDomain { binding: &person, factory: &factory, cache: &cache, client_version: "9.9.9" };
        let reply = domain.get();
        assert_eq!((reply.status, serde_json::from_slice::<Value>(reply.body_bytes()).unwrap()), (200, get));
        let reply = domain.post(br#"{"action":"setup"}"#);
        assert_eq!((reply.status, serde_json::from_slice::<Value>(reply.body_bytes()).unwrap()), post);
        for body in [&b"{\"action\":\"other\"}"[..], b"not json", b""] {
            let reply = domain.post(body);
            assert_eq!((reply.status, serde_json::from_slice::<Value>(reply.body_bytes()).unwrap()), (400, json!({"ok": false, "error": "unsupported_action"})));
        }
    }
    assert_eq!(*cache.0.lock().unwrap(), 0);
    // This owner off Windows: no person's sandbox, whatever the profile says.
    if !cfg!(windows) {
        let owner = CodexSandbox::new(BTreeMap::new());
        assert!(owner.bind().unwrap().is_none());
        let elsewhere = run_thread_config(None, || panic!("the run environment is read only on Windows"), true, Path::new("/w"));
        assert_eq!(elsewhere, json!({}));
    }
}

#[test]
fn the_probe_asks_codex_only_when_its_files_changed() {
    let vectors = vectors();
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let executable = temp.path().join("codex.exe");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(&executable, "binary-1").unwrap();
    let cache = ProbeCache::default();
    let spawns = Mutex::new(0usize);
    let next = Mutex::new("ready");
    let write = |file: &str, text: &str| {
        let path = home.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    for step in vectors["probe"].as_array().unwrap() {
        let name = step["step"].as_str().unwrap();
        match name {
            "write the marker only" => write(".sandbox/setup_marker.json", "{}"),
            "write the users file and the config" => {
                write(".sandbox-secrets/sandbox_users.json", "{}");
                write("config.toml", "[windows]\nsandbox = \"elevated\"\n");
            }
            "the config changes; Codex now says update required" => {
                write("config.toml", "[windows]\nsandbox = \"elevated\"\n# changed\n");
                *next.lock().unwrap() = "updateRequired";
            }
            "the binary changes; Codex now refuses" => {
                std::fs::write(&executable, "binary-2-longer").unwrap();
                *next.lock().unwrap() = "refused";
            }
            "Codex answers again" => *next.lock().unwrap() = "ready",
            "forget remembered answers" => cache.reset(),
            "remove the users file" => std::fs::remove_file(home.join(".sandbox-secrets/sandbox_users.json")).unwrap(),
            _ => {
                let answer = cache.probe(&executable, "sha", &home, &|| {
                    *spawns.lock().unwrap() += 1;
                    match *next.lock().unwrap() {
                        "refused" => Err("status_unavailable".into()),
                        status => Ok(status == "ready"),
                    }
                });
                assert_eq!(json!(answer), step["answer"], "{name}");
            }
        }
        assert_eq!(json!(*spawns.lock().unwrap()), step["spawns"], "{name}");
    }
}

/// A fake `codex app-server --stdio`: answers the metadata methods, sends
/// `setupCompleted` before its `setupStart` answer, and writes what it got.
#[cfg(unix)]
const FAKE_CODEX: &str = r#"#!/bin/sh
dir=${0%/*}
printf '%s\n' "$CODEX_HOME" > "$dir/home"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$dir/inputs"
  case "$line" in *'"id":'*) ;; *) continue ;; esac
  rest=${line#*\"id\":}; id=${rest%%[,\}]*}
  rest=${line#*\"method\":\"}; method=${rest%%\"*}
  case "$method" in
    initialize) printf '{"id":%s,"result":{"userAgent":"fake"}}\n' "$id" ;;
    config/read) printf '{"id":%s,"result":{"config":{"windows":{"sandbox":"elevated"}}}}\n' "$id" ;;
    windowsSandbox/readiness)
      state=notConfigured; [ -f "$dir/set-up" ] && state=ready
      printf '{"id":%s,"result":{"status":"%s"}}\n' "$id" "$state" ;;
    windowsSandbox/setupStart)
      : > "$dir/set-up"
      printf '{"method":"windowsSandbox/setupCompleted","params":{"mode":"elevated","success":true,"error":null}}\n'
      printf '{"id":%s,"result":{"started":true}}\n' "$id" ;;
    *) printf '{"id":%s,"error":{"code":-32601,"message":"no"}}\n' "$id" ;;
  esac
done
"#;

/// The real adapter session through the process helper (needs
/// `FN3_AGENT_HELPER`): Settings' read, then the setup whose completion
/// arrives before its start answer, then the run half's probe.
#[cfg(unix)]
#[test]
fn the_adapter_session_speaks_to_a_codex_app_server() {
    use std::os::unix::fs::PermissionsExt;
    let Some(helper) = std::env::var_os("FN3_AGENT_HELPER").map(PathBuf::from) else {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host to run the sandbox session test");
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let codex = root.join("codex");
    std::fs::write(&codex, FAKE_CODEX).unwrap();
    std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
    let home = root.join("person-home");
    let binding = MetadataBinding {
        executable: codex.clone(),
        cwd: root.clone(),
        env: [("CODEX_HOME".to_owned(), home.to_string_lossy().into_owned()), ("PATH".to_owned(), "/usr/bin:/bin".to_owned())].into(),
    };
    let verified = Arc::new(Mutex::new(Vec::new()));
    let seen = verified.clone();
    let sessions = AdapterSessions {
        helper,
        verify: Box::new(move |binding| {
            seen.lock().unwrap().push(binding.executable.clone());
            Ok(Vec::new())
        }),
    };
    struct Fixed(MetadataBinding);
    impl PersonalCodexBinding for Fixed {
        fn bind(&self) -> Result<Option<MetadataBinding>, String> {
            Ok(Some(self.0.clone()))
        }
    }
    let person = Fixed(binding.clone());
    let cache = Count::default();
    let domain = SandboxDomain { binding: &person, factory: &sessions, cache: &cache, client_version: "9.9.9" };
    let body = |reply: codevalanche_desktop_domain_api::local_host::HttpReply| serde_json::from_slice::<Value>(reply.body_bytes()).unwrap();

    let read = body(domain.get());
    assert_eq!(read, json!({"ok": true, "supported": true, "status": {"mode": "elevated", "readiness": "notConfigured", "state": "setupNeeded"}}));
    assert_eq!(std::fs::read_to_string(root.join("home")).unwrap().trim(), home.to_string_lossy());
    let set_up = body(domain.post(br#"{"action":"setup"}"#));
    assert_eq!(set_up, json!({"ok": true, "status": {"mode": "elevated", "readiness": "ready", "state": "ready"}}));
    assert_eq!(*cache.0.lock().unwrap(), 1);
    assert_eq!(*verified.lock().unwrap(), vec![codex.clone(), codex.clone()]);

    // What the CLI got: Node's frames, the readiness request without params.
    let inputs: Vec<Value> = std::fs::read_to_string(root.join("inputs")).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let methods: Vec<&str> = inputs.iter().map(|f| f["method"].as_str().unwrap()).collect();
    assert_eq!(
        methods,
        ["initialize", "initialized", "config/read", "windowsSandbox/readiness", "initialize", "initialized", "windowsSandbox/setupStart", "config/read", "windowsSandbox/readiness"]
    );
    assert_eq!(inputs[0]["params"], json!({"clientInfo": {"name": "codevalanche", "title": "Codevalanche", "version": "9.9.9"}, "capabilities": {"experimentalApi": true, "requestAttestation": false}}));
    assert_eq!(inputs[1], json!({"method": "initialized"}));
    assert_eq!(inputs[3].as_object().unwrap().keys().collect::<Vec<_>>(), ["id", "method"], "{}", inputs[3]);
    assert_eq!(inputs[6]["params"], json!({"mode": "elevated"}));

    // The run half asks the same Codex once and remembers it.
    for dir in STATE_DIRS {
        std::fs::create_dir_all(home.join(dir)).unwrap();
    }
    for [dir, file] in SETUP_FILES {
        std::fs::write(home.join(dir).join(file), "{}").unwrap();
    }
    let probes = ProbeCache::default();
    let ask = || probes.probe(&codex, "sha", &home, &|| status_ready(binding.clone(), &sessions));
    assert!(ask());
    assert!(ask());
    let opened = verified.lock().unwrap().len();
    assert_eq!(opened, 3, "the second probe is remembered");
}

#[cfg(windows)]
#[test]
fn codex_auxiliary_sandbox_rejects_a_writable_windows_setup_junction() {
    let root = dunce::canonicalize(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")).unwrap();
    let temp = tempfile::tempdir_in(root).unwrap();
    let terminal_state = temp.path().join("terminal").join(".sandbox");
    let app_data = temp.path().join("data");
    let home = app_data.join("home");
    let link = home.join(".sandbox");
    std::fs::create_dir_all(&terminal_state).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    assert!(process::validate_codex_auxiliary_home(&app_data, &home).is_ok());
    junction::create(&terminal_state, &link).unwrap();
    std::fs::write(link.join("through.txt"), b"junction forwards writes").unwrap();
    assert_eq!(std::fs::read(terminal_state.join("through.txt")).unwrap(), b"junction forwards writes");
    let validation = process::validate_codex_auxiliary_home(&app_data, &home);
    std::fs::remove_dir(link).unwrap();
    assert!(validation.is_err());
}

#[test]
fn a_home_that_is_not_ready_or_cannot_be_asked_changes_nothing() {
    let home = Path::new("/fixture/run");
    assert_eq!(resolve_thread_config(None, true, home, &|_| Ok(false)), None);
    assert_eq!(resolve_thread_config(None, true, home, &|_| Err("spawn failed".into())), None);
    assert_eq!(resolve_thread_config(None, false, home, &|_| panic!("only Windows has this sandbox")), None);
}
