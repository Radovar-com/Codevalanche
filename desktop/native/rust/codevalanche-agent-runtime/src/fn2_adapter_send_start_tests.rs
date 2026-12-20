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
