//! L5e item 6: the launch of a managed Anthropic / OpenAI API-key run and of a
//! managed vendor-gateway run. A lease's key reaches the child's environment
//! and nothing else: it is never written to the isolated home, and the
//! other provider keys the app holds are not handed along. Synthetic keys.
use codevalanche_agent_runtime::{
    ports::ModelChoice,
    provider_routes::{
        engine::AdoptOnly,
        launch::{launch, route_of, LaunchInput},
        managed,
    },
};
use codevalanche_ai_connections::{connections_runtime::RuntimeAuthority, Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path, sync::Arc};

#[cfg(unix)]
#[path = "support/child_witness.rs"]
mod child_witness;
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}
struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}

const EPOCH: &str = "epoch_alpha";
const ANTHROPIC: &str = "cvconn_00000001-0000-4000-8000-000000000001";
const OPENAI: &str = "cvconn_00000002-0000-4000-8000-000000000002";
const DEEPSEEK: &str = "cvconn_00000003-0000-4000-8000-000000000003";
const KEY_ANTHROPIC: &str = "synthetic-key-anthropic";
const KEY_OPENAI: &str = "synthetic-key-openai";
const KEY_DEEPSEEK: &str = "synthetic-key-deepseek";

fn binding(n: u32, provider: &str, key: &str) -> Value {
    let id = format!("cvconn_{n:08}-0000-4000-8000-{n:012}");
    json!({"connectionId": id, "providerId": provider, "credentialValue": key, "runConfig": {},
        "activation": {"activationId": format!("act_{n}"), "connectionId": id, "configRevision": 1, "credentialRef": {"credentialId": format!("cred_{n}"), "version": "v1"},
            "storeEpoch": EPOCH, "policyId": "codevalanche-api-key", "policyRevision": 1, "enabledForNewRuns": true}})
}
fn authority() -> (Arc<RuntimeAuthority>, String) {
    let authority = Arc::new(RuntimeAuthority::new());
    let incarnation = authority.apply(&json!({"operation": "challenge"}))["incarnationId"].as_str().unwrap().to_owned();
    let frame = json!({"operation": "snapshot", "incarnationId": incarnation, "storeEpoch": EPOCH, "storeRevision": 1, "legacyDefaults": {},
        "connections": [binding(1, "anthropic", KEY_ANTHROPIC), binding(2, "openai", KEY_OPENAI), binding(3, "deepseek", KEY_DEEPSEEK)]});
    assert_eq!(authority.apply(&frame)["ok"], true);
    (authority, incarnation)
}

struct World {
    dir: tempfile::TempDir,
    env: BTreeMap<String, String>,
    ctx: Context,
}
fn world() -> World {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let root = app_folder(dir.path());
    let env: BTreeMap<String, String> = [
        ("PATH", "/usr/bin".to_owned()),
        ("HOME", root.join("home").to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", root.join("user-data").to_string_lossy().into_owned()),
        ("ANTHROPIC_API_KEY", "ambient-anthropic".to_owned()),
        ("OPENAI_API_KEY", "ambient-openai".to_owned()),
        ("DEEPSEEK_API_KEY", "ambient-deepseek".to_owned()),
        ("GEMINI_API_KEY", "ambient-gemini".to_owned()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();
    std::fs::create_dir_all(root.join("home")).unwrap();
    std::fs::create_dir_all(root.join("user-data")).unwrap();
    let ctx = Context::new(root.join("user-data"), env.clone(), 1_800_000_000_000, Arc::new(Offline), Arc::new(NoCustody)).unwrap();
    World { dir, env, ctx }
}
fn choice(harness: &str, driver: &str, connection: &str) -> ModelChoice {
    ModelChoice { connection_id: connection.into(), driver_id: driver.into(), model_id: "synthetic-model".into(), harness_id: harness.into() }
}
fn input<'a>(world: &'a World, choice: &'a ModelChoice, authority: &Arc<RuntimeAuthority>) -> LaunchInput<'a> {
    LaunchInput {
        ctx: &world.ctx,
        raw_env: &world.env,
        choice,
        workspace_id: "ws",
        conversation_id: "conversation",
        run_id: "run",
        request: &Value::Null,
        projects: None,
        starter: Arc::new(AdoptOnly),
        cancelled: &|| false,
        connections: authority.clone(),
        notice: None,
        cache_authority: None,
    }
}
/// No file under `root` holds `needle`.
fn assert_nowhere_on_disk(root: &Path, needle: &str) {
    let mut stack = vec![root.to_path_buf()];
    while let Some(path) = stack.pop() {
        if path.is_dir() {
            stack.extend(std::fs::read_dir(&path).unwrap().map(|entry| entry.unwrap().path()));
        } else if let Ok(bytes) = std::fs::read(&path) {
            assert!(!String::from_utf8_lossy(&bytes).contains(needle), "{} holds the key", path.display());
        }
    }
}

#[test]
fn a_managed_anthropic_key_runs_in_its_own_home_with_only_its_own_key() {
    let (authority, _) = authority();
    let mut world = world();
    world.env.insert("ANTHROPIC_AUTH_TOKEN".into(), "ambient-token".into());
    let chosen = choice("claude-code", "anthropic", ANTHROPIC);
    let launched = launch(route_of("claude-code", "anthropic"), &input(&world, &chosen, &authority)).expect("launched");
    let env = &launched.env;
    assert_eq!(env["ANTHROPIC_API_KEY"], KEY_ANTHROPIC);
    assert!(!env.contains_key("ANTHROPIC_AUTH_TOKEN"), "the direct Anthropic API-key route must use only ANTHROPIC_API_KEY");
    assert_eq!(env["ANTHROPIC_BASE_URL"], managed::ANTHROPIC_API_BASE);
    assert!(env["CLAUDE_CONFIG_DIR"].contains("claude-local-sessions"), "{}", env["CLAUDE_CONFIG_DIR"]);
    assert!(!env.contains_key("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"), "with Anthropic as the chosen provider the CLI runs as shipped");
    for other in ["OPENAI_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY"] {
        assert!(!env.contains_key(other), "{other} travelled with the run");
    }
    let run = launched.connection.expect("the run holds its lease");
    assert_eq!(run.lease().unwrap().connection_id(), ANTHROPIC);
    run.assert_current().expect("current");
    assert_nowhere_on_disk(world.dir.path(), KEY_ANTHROPIC);
}

#[test]
fn a_managed_openai_key_runs_in_a_home_named_for_its_execution() {
    let (authority, _) = authority();
    let world = world();
    let chosen = choice("codex", "openai", OPENAI);
    let launched = launch(route_of("codex", "openai"), &input(&world, &chosen, &authority)).expect("launched");
    let run = launched.connection.expect("the run holds its lease");
    let scope = managed::codex_api_key_scope(run.lease().unwrap(), KEY_OPENAI);
    let home = Path::new(&world.env["CODEVALANCHE_DESKTOP_USER_DATA_DIR"]).join("codex-api-key-homes").join(&scope);
    assert_eq!(launched.env["CODEX_HOME"], home.to_string_lossy());
    assert_eq!(launched.env["OPENAI_API_KEY"], KEY_OPENAI);
    assert!(!launched.env.contains_key("DEEPSEEK_API_KEY") && !launched.env.contains_key("ANTHROPIC_API_KEY"));
    let config = std::fs::read_to_string(home.join("config.toml")).expect("the nonsecret configuration");
    assert!(config.contains("cli_auth_credentials_store = \"ephemeral\"") && config.contains("forced_login_method = \"api\""), "{config}");
    assert_nowhere_on_disk(world.dir.path(), KEY_OPENAI);
}

#[test]
fn a_managed_vendor_key_binds_its_lease_into_the_gateway_run() {
    let (authority, _) = authority();
    let world = world();
    for harness in ["claude-code", "codex"] {
        let route = route_of(harness, "deepseek");
        let Some(route) = route else { continue };
        let chosen = choice(harness, "deepseek", DEEPSEEK);
        let launched = launch(Some(route), &input(&world, &chosen, &authority)).unwrap_or_else(|error| panic!("{harness}: {} {}", error.code, error.message));
        let run = launched.connection.expect("the run holds its lease");
        assert_eq!(run.lease().unwrap().connection_id(), DEEPSEEK, "{harness}");
        assert!(launched.env.values().any(|value| value == KEY_DEEPSEEK), "{harness}: the vendor key is the run's key");
        if harness == "claude-code" {
            assert_eq!(launched.env.get("ANTHROPIC_AUTH_TOKEN").map(String::as_str), Some(KEY_DEEPSEEK), "the gateway keeps its required token transport");
            // 24 Nov 2026: a run that never talks to Anthropic sends Anthropic nothing of its own either.
            assert_eq!(launched.env.get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC").map(String::as_str), Some("1"), "Claude Code's statistics and error reports are off on a gateway run");
        }
        assert!(!launched.env.values().any(|value| value.contains("ambient-")), "{harness}: no ambient key travelled");
        assert_nowhere_on_disk(world.dir.path(), KEY_DEEPSEEK);
    }
}

/// A refusal that reaches the screen without its `code` field still names itself:
/// the message is the code, never an English sentence the screen would have to know.
#[test]
fn a_claude_run_without_a_model_is_refused_by_code_alone() {
    let (authority, _) = authority();
    let world = world();
    for (driver, connection) in [("anthropic", ANTHROPIC), ("deepseek", DEEPSEEK)] {
        let unchosen = ModelChoice { model_id: String::new(), ..choice("claude-code", driver, connection) };
        let refused = launch(route_of("claude-code", driver), &input(&world, &unchosen, &authority)).err().expect("refused");
        assert_eq!((refused.status, refused.code.as_str(), refused.message.as_str()), (409, "ambiguous_model", "ambiguous_model"), "{driver}");
    }
}

#[test]
fn a_connection_native_does_not_publish_is_refused_before_anything_starts() {
    let (authority, _) = authority();
    let world = world();
    let missing = "cvconn_00000009-0000-4000-8000-000000000009";
    let claude = launch(route_of("claude-code", "anthropic"), &input(&world, &choice("claude-code", "anthropic", missing), &authority)).err().expect("refused");
    assert_eq!((claude.code.as_str(), claude.message.as_str()), ("connection_instance_missing", "connection_instance_missing"));
    let codex = launch(route_of("codex", "openai"), &input(&world, &choice("codex", "openai", missing), &authority)).err().expect("refused");
    assert_eq!((codex.code.as_str(), codex.message.as_str()), ("connection_instance_missing", managed::ACCOUNT_CHANGED_MESSAGE));
    // A provider's connection named for another provider.
    let mismatch = launch(route_of("codex", "openai"), &input(&world, &choice("codex", "openai", ANTHROPIC), &authority)).err().expect("refused");
    assert_eq!(mismatch.code, "connection_provider_mismatch");
}

#[test]
fn unmanaged_routes_and_unconfigured_native_sources_keep_their_environment() {
    let (authority, _) = authority();
    let world = world();
    // The application's own folder is private to the desktop process.
    let mut terminal = world.env.clone();
    terminal.remove("CODEVALANCHE_DESKTOP_USER_DATA_DIR").expect("the app has its own folder");
    let native_choice=choice("claude-code", "anthropic-cli", "0123456789abcdef0123456789abcdef");
    let unmanaged_choice=choice("unmanaged-harness","unmanaged-driver","unmanaged-source");
    let unmanaged = launch(None, &input(&world, &unmanaged_choice, &authority)).expect("unmanaged route");
    assert!(unmanaged.connection.is_none());
    assert_eq!(unmanaged.env, terminal);
    // An unconfigured subscription needs no app key or lease. The CLI must
    // use its own sign-in even when the terminal also has an API key.
    // The disabled-source case is covered by native_source_launch.
    let account = launch(route_of("claude-code", "anthropic-cli"), &input(&world, &native_choice, &authority)).expect("the CLI's own sign-in starts");
    let mut subscription = terminal.clone();
    assert_eq!(subscription.remove("ANTHROPIC_API_KEY").as_deref(), Some("ambient-anthropic"));
    assert!(!account.env.contains_key("ANTHROPIC_API_KEY"));
    assert_eq!(account.env, subscription, "only the conflicting API key is removed");
    let run = account.connection.expect("the source is still watched for the owner's later choice");
    assert!(run.lease().is_none(), "no app key for a native sign-in");
    // The ambient API-key route remains distinct and watches its actual key.
    let alias = codevalanche_ai_connections::connections_runtime::legacy_alias("anthropic").unwrap();
    let ambient = launch(route_of("claude-code", "anthropic"), &input(&world, &choice("claude-code", "anthropic", &alias), &authority)).expect("launched");
    let run = ambient.connection.expect("the ambient key is watched");
    assert!(run.lease().is_none());
    assert_eq!(ambient.env.get("ANTHROPIC_API_KEY").map(String::as_str), Some("ambient-anthropic"));
    assert_eq!(ambient.env, terminal);
}

/// V16: the gateway's process holds the run's vendor key and nothing the app
/// keeps for itself, whichever of its keys the store has loaded.
#[test]
#[cfg(unix)]
fn a_gateways_process_holds_only_the_runs_own_key() {
    let (authority, _) = authority();
    let mut world = world();
    world.env = child_witness::inside_the_app(&world.env);
    world.ctx.env = world.env.clone();
    for (harness, driver, connection, allowed) in [
        ("claude-code", "deepseek", DEEPSEEK, &["ANTHROPIC_API_KEY"][..]),
        ("codex", "deepseek", DEEPSEEK, &["DEEPSEEK_API_KEY", "OPENAI_API_KEY"]),
        ("claude-code", "anthropic", ANTHROPIC, &["ANTHROPIC_API_KEY"]),
        ("codex", "openai", OPENAI, &["OPENAI_API_KEY", "CODEVALANCHE_DESKTOP_CODEX_HOME"]),
    ] {
        let route = route_of(harness, driver);
        if route.is_none() && driver == "deepseek" { continue }
        let chosen = choice(harness, driver, connection);
        let env = launch(route, &input(&world, &chosen, &authority)).unwrap_or_else(|error| panic!("{harness}: {}", error.code)).env;
        assert!(!env.values().any(|value| value == "synthetic-app-marker"), "{harness}/{driver}: an app value travelled");
        let held = child_witness::reached(&env, &[]);
        let extra: Vec<_> = held.iter().filter(|name| !allowed.contains(&name.as_str())).collect();
        assert!(extra.is_empty(), "{harness}/{driver} was handed {extra:?}");
        assert!(env.contains_key("V16_PERSONS_OWN"));
    }
}
