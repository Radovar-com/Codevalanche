//! DRUM-ZI 28 Nov 2026: the start of a turn, from Send to the first sign on
//! screen, with an imitated Claude CLI and no real request. On Maintainer's PC
//! `model_reserved` took 2-4.4 s (median per day, 304 starts).
use crate::fn2_adapter::*;
use std::time::Instant;

struct Transport;
impl fn2::HttpTransport for Transport {
    fn execute(&self, _: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> {
        Err(fn2::TransportError::Upstream)
    }
}
struct Custody;
impl fn2::SecretCustody for Custody {
    fn available(&self) -> bool { false }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("unavailable".into()) }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("unavailable".into()) }
}
struct Lease;
impl InvocationLease for Lease {
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
}
struct Authority;
impl ModelInvocationAuthority for Authority {
    fn reserve(&self, _: &AgentContext, _: &AcquireModel, _: &ModelFacts) -> AgentResult<InvocationAdmission> {
        Ok(InvocationAdmission::Ready(Box::new(Lease)))
    }
}
impl ThirdPartyMaterialPort for Authority {
    fn acquire(&self, _: &fn2::Context, _: &AcquireModel, _: &ModelFacts) -> AgentResult<Box<dyn QualifiedProgram>> {
        panic!("a Claude run acquires no third-party program")
    }
}

fn real_now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

struct World {
    _temp: tempfile::TempDir,
    owner: Arc<AiConnections>,
    port: Fn2AiPort,
    context: fn2::Context,
    workspace: PathBuf,
    profile: PathBuf,
}

fn world() -> World {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::tempdir_in(root).unwrap();
    let home = temp.path().join("home");
    let profile = temp.path().join("profile");
    let workspace = temp.path().join("workspace");
    let bin = home.join(".local").join("bin");
    for path in [&home, &profile, &workspace, &bin] {
        std::fs::create_dir_all(path).unwrap();
    }
    // The imitated CLI: a real program that is never asked for a model.
    let fixture = PathBuf::from(std::env::var_os("FN3_ACTOR_FIXTURE").expect("FN3_ACTOR_FIXTURE is required"));
    let cli = bin.join(if cfg!(windows) { "claude.exe" } else { "claude" });
    std::fs::copy(&fixture, &cli).unwrap();
    std::fs::write(
        home.join(".credentials.json"),
        r#"{"claudeAiOauth":{"accessToken":"imitated","refreshToken":"imitated","expiresAt":4102444800000,"scopes":["user:inference"],"subscriptionType":"pro"}}"#,
    )
    .unwrap();
    std::fs::write(
        profile.join("settings.json"),
        r#"{"schemaVersion":"1.0.0","providers":[{"providerId":"anthropic-cli","activation":"enabled","enabled":true}]}"#,
    )
    .unwrap();
    let home_text = home.to_str().unwrap().to_owned();
    let mut env = std::collections::BTreeMap::from([
        ("HOME".into(), home_text.clone()),
        ("USERPROFILE".into(), home_text.clone()),
        ("CODEX_HOME".into(), home.join(".codex").to_string_lossy().into_owned()),
        ("CLAUDE_CONFIG_DIR".into(), home_text),
        ("CODEVALANCHE_CLAUDE_CLI_PATH".into(), cli.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), profile.to_string_lossy().into_owned()),
    ]);
    #[cfg(windows)]
    env.insert("SystemRoot".into(), std::env::var("FN3_SYSTEM_ROOT").expect("FN3_SYSTEM_ROOT is required"));
    // The app opened ten minutes ago: the port was composed then.
    let context = fn2::Context::new(profile.clone(), env, real_now() - 600_000, Arc::new(Transport), Arc::new(Custody)).unwrap();
    let owner = Arc::new(AiConnections::new(&context));
    let port = Fn2AiPort::new(owner.clone(), context.clone(), Arc::new(Authority), Arc::new(Authority)).unwrap();
    World { _temp: temp, owner, port, context, workspace, profile }
}

fn at(context: &fn2::Context, now_ms: i64) -> fn2::Context {
    let mut context = context.clone();
    context.now_ms = now_ms;
    context
}

fn models_at(world: &World, now_ms: i64) -> (Value, u128) {
    let began = Instant::now();
    let response = world
        .owner
        .handle(&at(&world.context, now_ms), &fn2::Request::new("GET", "/api/codevalanche-desktop/models", fn2::json_compat::from_host(&Value::Null)))
        .unwrap();
    let ms = began.elapsed().as_millis();
    assert_eq!(response.status, 200);
    (fn2::json_compat::to_host(&fn2::json_compat::from_slice(&response.body).unwrap()), ms)
}

/// The imitated account is signed in: its check answered at `now_ms`.
fn signed_in_at(world: &World, now_ms: i64) {
    let context = at(&world.context, now_ms);
    let home = Provider::Claude.home(&context).unwrap();
    let status = fn2::accounts::claude::detect(&context, &home);
    assert!(fn2::accounts::claude::record(&context, &status, "verified", Some("pro")), "the imitated check is recorded");
}

fn choice(models: &Value) -> ModelChoice {
    let row = models["models"]
        .as_array()
        .and_then(|rows| rows.iter().find(|m| m["modelChoice"]["harnessId"] == "claude-code" && m["modelChoice"]["driverId"] == "anthropic-cli"))
        .unwrap_or_else(|| panic!("no Claude model offered: {}", models["connections"]));
    ModelChoice {
        connection_id: row["modelChoice"]["connectionId"].as_str().unwrap().into(),
        driver_id: "anthropic-cli".into(),
        model_id: row["modelChoice"]["modelId"].as_str().unwrap().into(),
        harness_id: "claude-code".into(),
    }
}

fn send(world: &World, run_id: &str, choice: &ModelChoice) -> (AgentResult<()>, u128, Value) {
    let agent = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: world.profile.clone(),
            profile_dir: world.profile.clone(),
            home_dir: world.profile.clone(),
            tenant_id: "t".into(),
            owner_id: "u".into(),
            now: "2026-11-28T17:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "req".into(),
        now: "2026-11-28T17:00:00.000Z".into(),
    };
    let request = AcquireModel {
        choice: choice.clone(),
        native_default: None,
        effort: None,
        native_permission: None,
        workspace: world.workspace.clone(),
        workspace_id: "w".into(),
        conversation_id: "c".into(),
        provider_request: json!({"runId": run_id}),
        stop: Default::default(),
        notice: None,
    };
    let opened = crate::runtime::turn_start_trace::open();
    crate::runtime::turn_start_trace::bind(run_id);
    drop(opened);
    crate::runtime::turn_start_trace::run_step(run_id, "model_requested");
    let began = Instant::now();
    let result = crate::runtime::turn_start_trace::on_run(run_id, || world.port.acquire(&agent, &request)).map(|_| ());
    let ms = began.elapsed().as_millis();
    crate::runtime::turn_start_trace::run_step(run_id, "model_reserved");
    crate::runtime::turn_start_trace::process_started(run_id);
    (result, ms, crate::runtime::turn_start_trace::timing(run_id).unwrap_or(Value::Null))
}

fn steps(timing: &Value) -> Vec<(String, u64)> {
    timing["steps"].as_array().unwrap().iter().map(|s| (s["step"].as_str().unwrap().to_owned(), s["ms"].as_u64().unwrap())).collect()
}

/// Send, with the window showing Claude signed in: the account was checked
/// after the app opened (its check runs at every opening and every few
/// hours), and the window read the models list just now.
#[test]
#[cfg_attr(not(windows), ignore = "FN2 immutable program lease is Windows-only")]
fn send_after_a_sign_in_checked_since_the_app_opened_starts_at_once() {
    let world = world();
    signed_in_at(&world, real_now() - 300_000);
    let (shown, shown_ms) = models_at(&world, real_now());
    let (_, again_ms) = models_at(&world, real_now());
    let choice = choice(&shown);
    eprintln!("window: models list {shown_ms} ms, again {again_ms} ms ({})", shown["servedFrom"]);
    for round in 0..3 {
        let (result, ms, timing) = send(&world, &format!("run_send_start_{round}"), &choice);
        eprintln!("Send {round}: {ms} ms {:?}", steps(&timing));
        assert!(result.is_ok(), "the model the window shows is admitted: {:?}", result.err().map(|e| e.code));
        let rereads = steps(&timing).iter().filter(|(step, _)| step == "acquire.models_reread").count();
        assert_eq!(rereads, 0, "the list the window just read is not read again a second apart: {timing}");
        assert!(ms < 1_500, "the model is reserved without waiting: {ms} ms {timing}");
    }
}

struct Program0;
impl QualifiedProgram for Program0 {
    fn base_command(&self) -> std::process::Command { std::process::Command::new("codex-fixture") }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
}

/// A Codex run whose home sits in the app's own folder.
fn codex_reservation(world: &World, home: &std::path::Path) -> Fn2Reservation {
    let environment = std::collections::BTreeMap::from([("CODEX_HOME".to_owned(), home.to_string_lossy().into_owned())]);
    Fn2Reservation {
        project_own: Default::default(),
        private_environment_values: Vec::new(),
        _approval: None,
        facts: ModelFacts {
            choice: ModelChoice { connection_id: "c".into(), driver_id: "codex".into(), model_id: "m".into(), harness_id: "codex".into() },
            account: Value::Null,
            bound_usage: crate::ports::BoundUsage::Unknown,
            model: json!({}),
            connection: json!({}),
            credential_generation: "1".into(),
        },
        snapshot: world.owner.snapshot(&world.context).unwrap(),
        executable: Program::ThirdParty(Box::new(Program0)),
        invocation: Box::new(Lease),
        cwd: world.workspace.clone(),
        environment,
        account_binding: None,
        engine: None,
        connection: None,
        acp: None,
        zcode: None,
        pi: None,
        muse: None,
        opencode: None,
        default_lease: None,
    }
}

/// 22 Dec 2026: one Send to Codex walked its whole home (2,570 files on the maintainer's
/// PC) five times. Planning reads the run's facts; only a start checks every file.
#[test]
fn a_codex_home_is_checked_file_by_file_only_when_a_process_starts() {
    let world = world();
    let home = world.profile.join("providers").join("codex-subscription");
    std::fs::create_dir_all(home.join("sessions")).unwrap();
    let outside = world.workspace.join("outside");
    std::fs::write(&outside, "personal").unwrap();
    let model = codex_reservation(&world, &home);
    let started = model.launch_material(&["app-server".into()]).unwrap();
    let planned = model.planned_launch(&["app-server".into()]).unwrap();
    assert_eq!((&planned.executable, &planned.args, &planned.cwd, &planned.environment), (&started.executable, &started.args, &started.cwd, &started.environment));

    std::fs::hard_link(&outside, home.join("sessions").join("linked")).unwrap();
    assert_eq!(model.launch_material(&[]).err().unwrap().code, "native_codex_home_unavailable", "no process starts in a home with a foreign link");
    assert_eq!(model.planned_launch(&[]).unwrap().environment, started.environment, "planning does not walk the home");
    let mut without = codex_reservation(&world, &home);
    without.environment.clear();
    assert_eq!(without.planned_launch(&[]).err().unwrap().code, "native_codex_home_unavailable");
}

/// A held CLI may take the turn with no other start, so each home is read in
/// full once at admission: a saved profile's and the default one as well.
#[test]
fn a_home_with_a_foreign_link_is_not_admitted() {
    let world = world();
    let outside = world.workspace.join("outside");
    std::fs::write(&outside, "personal").unwrap();
    for home in [world.profile.join("codex-account-profiles").join("acct_01234567"), world.profile.join("providers").join("codex-subscription")] {
        std::fs::create_dir_all(home.join("sessions")).unwrap();
        let environment = std::collections::BTreeMap::from([("CODEX_HOME".to_owned(), home.to_string_lossy().into_owned())]);
        accounts::admit_codex_home(&world.context, &environment).unwrap();
        std::fs::hard_link(&outside, home.join("sessions").join("linked")).unwrap();
        assert_eq!(accounts::admit_codex_home(&world.context, &environment).err().unwrap().code, "native_codex_home_unavailable");
    }
    let source = include_str!("fn2_adapter.rs");
    assert!(source.contains("accounts::admit_codex_home(&snapshot.context, &environment)?;"), "acquire admits these homes");
}

/// Between two checks on disk an open turn still learns, at its next wake, that
/// the app removed the account it runs on. Another account's removal ends nothing.
#[test]
fn an_account_removed_in_the_app_ends_its_run_without_waiting_for_the_disk_check() {
    let world = world();
    let root = world.profile.join("codex-account-profiles");
    let run_on = |id: &str| {
        let home = root.join(id);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("auth.json"), format!(r#"{{"tokens":{{"account_id":"{id}","access_token":"imitated"}}}}"#)).unwrap();
        let mut model = codex_reservation(&world, &home);
        model.account_binding = Some(accounts::AccountBinding::observe(Provider::Codex, home, &model.environment));
        model
    };
    let ask = |path: &str, body: Value| {
        let request = fn2::Request::new("POST", path, fn2::json_compat::from_host(&body));
        world.owner.handle(&world.context, &request).unwrap().status
    };
    let remove = |id: &str| assert_eq!(ask("/api/codevalanche-desktop/codex/accounts", json!({"action":"remove","profileId":id})), 200);
    let (kept, removed) = (run_on("acct_01234567"), run_on("acct_89abcdef"));
    remove("acct_89abcdef");
    let refused = removed.idle_revocation().unwrap().err().expect("its account is gone");
    assert_eq!(refused.code, "native_account_credentials_stale");
    assert!(kept.idle_revocation().unwrap().is_ok(), "another account's run goes on");
    remove("acct_01234567");
    assert!(kept.idle_revocation().unwrap().is_err(), "each removal is seen, not only the first");
    // A sign-out of Claude (the imitated CLI) tells every open turn as well.
    let before = fn2::accounts::profiles::withdrawals();
    ask("/api/codevalanche-desktop/claude/auth", json!({"action":"logout"}));
    assert!(fn2::accounts::profiles::withdrawals() > before);
}

#[test]
fn removed_claude_connection_requires_a_new_choice() {
    // Two snapshots avoid modifying a live profile or a cached catalog.
    let remaining = world();
    let world = world();
    signed_in_at(&world, real_now() - 300_000);
    let mut previous = choice(&models_at(&world, real_now()).0);
    let id = "acct_aaaaaaaa";
    let home = Provider::Claude.root(&world.context).join(id);
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"second@example.test"}}"#).unwrap();
    let rows = fn2::accounts::profiles::list(&world.context, Provider::Claude);
    let saved = rows.iter().find(|row| row["profileId"] == id).unwrap();
    let secondary = saved["connectionId"].as_str().unwrap();
    assert_ne!(previous.connection_id, secondary);
    previous.connection_id = secondary.into();
    let mut env = world.context.env.clone();
    assert!(accounts::bind_profile_home(&world.context, Provider::Claude, secondary, &mut env).unwrap());
    assert_eq!(PathBuf::from(&env["CLAUDE_CONFIG_DIR"]), home);
    let world = remaining;
    signed_in_at(&world, real_now() - 300_000);
    let mut env = world.context.env.clone();
    assert!(!accounts::bind_profile_home(&world.context, Provider::Claude, secondary, &mut env).unwrap());
    assert_eq!(env, world.context.env);
    let current = choice(&models_at(&world, real_now()).0);
    assert_ne!(current.connection_id, previous.connection_id);
    let error = send(&world, "run_removed_profile", &previous).0.expect_err("the remaining login belongs to another choice");
    assert_eq!(error.code, "exact_native_account_unavailable");
    send(&world, "run_current_profile", &current).0.unwrap();
}

#[test]
fn replaced_primary_connection_keeps_its_verified_identity() {
    let world = world();
    let mut facts = codex_reservation(&world, &world.profile).facts;
    facts.choice.harness_id = "claude-code".into();
    facts.choice.driver_id = "anthropic-cli".into();
    facts.account = json!("primary@example.test");
    facts.connection = json!({"connectionId":"cvconn_current","accountRef":facts.account});
    facts.choice.connection_id = fn2::accounts::profiles::connection_id("anthropic-cli", "primary@example.test");
    let metadata = fn2::json::json!({
        "connections":[{"connectionId":"cvconn_current","driverId":"anthropic-cli","accountRef":"primary@example.test"}],
        "models":[{"modelChoice":{"connectionId":"cvconn_current","driverId":"anthropic-cli","harnessId":"claude-code","modelId":"m"}}]
    });
    let (_, current) = offered_model(&metadata, &facts.choice).unwrap();
    assert_eq!(current["accountRef"], facts.account);
    assert_eq!(current["connectionId"], facts.connection["connectionId"]);

    let home = Provider::Claude.home(&world.context).unwrap();
    std::fs::write(
        home.join(".claude.json"),
        r#"{"oauthAccount":{"emailAddress":"primary@example.test"}}"#,
    ).unwrap();
    signed_in_at(&world, real_now() - 300_000);
    let mut selected = choice(&models_at(&world, real_now()).0);
    selected.connection_id = facts.choice.connection_id;
    send(&world, "run_verified_primary", &selected).0.unwrap();
    selected.connection_id = crate::runtime::plan_stores::codex_threads::connection_id("anthropic-cli", None);
    send(&world, "run_unnamed_primary", &selected).0.unwrap();
}

#[test]
fn unrelated_provider_change_preserves_a_subscription_run() {
    let world = world();
    let runtime = fn2::secrets::SecretRuntime::new(Default::default());
    let mut run = codex_reservation(&world, &world.profile);
    run.snapshot = runtime.snapshot(&world.context);
    run.assert_current().unwrap();
    for value in ["synthetic", "changed", ""] {
        runtime.apply("groq", value).unwrap();
        assert!(!run.snapshot.is_current(), "the catalog still observes the global change");
        run.idle_revocation().unwrap().unwrap();
        run.assert_current().unwrap();
    }
}

/// The plan reads the selected key to log Codex in; the process and the
/// commands it runs start without it.
#[test]
fn the_selected_openai_key_logs_codex_in_and_never_reaches_its_process() {
    let world = world();
    let home = world.profile.join("providers").join("codex-subscription");
    std::fs::create_dir_all(&home).unwrap();
    let mut run = codex_reservation(&world, &home);
    run.facts.choice.driver_id = "openai".into();
    run.environment.insert("OPENAI_API_KEY".into(), "synthetic".into());
    run.environment.insert("DEEPSEEK_API_KEY".into(), "the-persons-own".into());
    assert_eq!(run.planned_launch(&[]).unwrap().environment["OPENAI_API_KEY"], "synthetic");
    let started = run.launch_material(&["app-server".into()]).unwrap().environment;
    assert!(!started.contains_key("OPENAI_API_KEY"), "a command Codex runs could read the key");
    assert_eq!(started["DEEPSEEK_API_KEY"], "the-persons-own");
    assert!(started.contains_key("CODEX_HOME"));
}

#[test]
fn own_provider_revocation_still_invalidates_a_run() {
    let world = world();
    let runtime = fn2::secrets::SecretRuntime::new(Default::default());
    runtime.apply("openai", "synthetic").unwrap();
    let mut run = codex_reservation(&world, &world.profile);
    run.facts.choice.driver_id = "openai".into();
    run.snapshot = runtime.snapshot(&world.context);
    run.environment.insert("OPENAI_API_KEY".into(), "synthetic".into());
    runtime.apply("groq", "unrelated").unwrap();
    run.assert_current().unwrap();
    runtime.apply("openai", "synthetic").unwrap();
    run.idle_revocation().unwrap().unwrap();
    runtime.apply("openai", "").unwrap();
    runtime.apply("openai", "synthetic").unwrap();
    assert_eq!(run.idle_revocation().unwrap().unwrap_err().code, "native_credentials_stale");
    assert_eq!(run.assert_current().unwrap_err().code, "native_credentials_stale");
}

#[test]
fn gateway_watches_the_vendor_key_behind_the_harness_alias() {
    let world = world();
    let runtime = fn2::secrets::SecretRuntime::new(Default::default());
    runtime.apply("deepseek", "synthetic").unwrap();
    let mut run = codex_reservation(&world, &world.profile);
    run.facts.choice.harness_id = "claude-code".into();
    run.facts.choice.driver_id = "deepseek".into();
    run.snapshot = runtime.snapshot(&world.context);
    run.environment.insert("ANTHROPIC_API_KEY".into(), "synthetic".into());
    run.environment.insert("ANTHROPIC_AUTH_TOKEN".into(), "synthetic".into());
    runtime.apply("anthropic", "independent").unwrap();
    run.assert_current().unwrap();
    runtime.apply("deepseek", "").unwrap();
    assert_eq!(run.idle_revocation().unwrap().unwrap_err().code, "native_credentials_stale");
    assert_eq!(run.assert_current().unwrap_err().code, "native_credentials_stale");
}

/// The plan's limits on the usage page belong to the signed-in Claude account:
/// a run on the person's own API key writes nothing there.
#[test]
fn a_run_on_an_own_api_key_never_changes_the_subscriptions_usage() {
    let world = world();
    let home = Provider::Claude.home(&world.context).unwrap();
    std::fs::write(home.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"primary@example.test"}}"#).unwrap();
    let mut run = codex_reservation(&world, &world.profile);
    run.facts.choice.harness_id = "claude-code".into();
    run.facts.choice.driver_id = "anthropic-cli".into();
    run.facts.choice.connection_id = "cvconn_main".into();
    run.environment.insert("CLAUDE_CONFIG_DIR".into(), home.to_string_lossy().into_owned());
    run.account_binding = Some(accounts::AccountBinding::observe(Provider::Claude, home, &run.environment));
    run.record_subscription_usage(&json!({"fiveHourStatus":"allowed","rateLimitObservedAt":5,"lastTurnInputTokens":23}));
    let filed = |field: &str| fn2::usage::read_snapshot(&world.context)["anthropic-cli"][field].clone();
    assert_eq!(filed("lastTurnInputTokens"), 23);
    assert!(filed("credentialFingerprint").is_string(), "the row names whose limits it holds");

    run.facts.choice.driver_id = "anthropic".into();
    run.record_subscription_usage(&json!({"fiveHourStatus":"rejected","lastTurnInputTokens":700}));
    // Without the account the run started with, there is no one to file it for.
    run.facts.choice.driver_id = "anthropic-cli".into();
    run.account_binding = None;
    run.record_subscription_usage(&json!({"fiveHourStatus":"rejected","lastTurnInputTokens":700}));
    assert_eq!((filed("lastTurnInputTokens"), filed("fiveHourStatus")), (fn2::json::json!(23), fn2::json::json!("allowed")));
}

/// An account chosen through its own slot keeps its limits under the account's
/// id: the run must find that row, and never another account's.
#[test]
fn a_run_finds_the_limits_of_its_own_codex_account_only() {
    let world = world();
    let logins: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-home-node.json")).unwrap();
    let home = Provider::Codex.home(&world.context).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("auth.json"), logins["auth"]["ready-a"].as_str().unwrap()).unwrap();
    let own = fn2::accounts::profiles::connection_id("codex", "acct-a");
    let login = fn2::usage::current_fingerprints(&world.context)[&format!("codex@{own}")].clone().expect("the account is signed in");
    let patch = fn2::json::json!({"connectionId":own,"credentialFingerprint":login,"rateLimitObservedAt":1,
        "rateLimitWindows":[{"windowName":"primary","windowMinutes":300,"resetsAt":2,"usedPercent":100,"observedAt":1}]});
    let options = fn2::usage::WriteOptions { connection_row_only: true, ..Default::default() };
    assert!(fn2::usage::write_provider_usage(&world.context, "codex", &patch, options));
    let mut choice = codex_reservation(&world, &world.profile).facts.choice;
    choice.connection_id = "63f2ebec-1c63-4e09-a1fc-10d73f9a2d71".into();
    let read = |physical: &str| usage::bound(&world.context, &choice, Some(physical));
    assert!(matches!(read(&own), crate::ports::BoundUsage::Observed(row) if row["rateLimitWindows"][0]["usedPercent"] == 100));
    let other = fn2::accounts::profiles::connection_id("codex", "acct-b");
    assert_eq!(read(&other), crate::ports::BoundUsage::Unknown);
}
