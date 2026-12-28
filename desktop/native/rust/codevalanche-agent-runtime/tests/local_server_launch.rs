//! L5a: admission of an external local server at launch, and the provider
//! activation a live run is gated on, against Node's real code
//! (the retired local-server-launch oracle ->
//! `tests/fixtures/fn3-agent-runtime/local-server-launch-node.json`). Node
//! answered over real loopback servers; here a transport serves the same
//! answers and counts the same requests.
#[path = "support/private_platform_fixture.rs"]
mod private_platform_fixture;

use codevalanche_ai_connections::{
    models::{local_server_launch, provider_activation},
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{Arc, Mutex},
};

#[cfg(unix)]
#[path = "support/child_witness.rs"]
mod child_witness;

fn fixture() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/local-server-launch-node.json");
    serde_json::from_slice(&std::fs::read(path).expect("fixture")).expect("json")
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

/// One loopback server: what it answers, and what it was asked.
#[derive(Default)]
struct Server {
    inventory: Value,
    native_models: Value,
    props: Value,
    responses: Value,
    messages: Value,
    counts: BTreeMap<&'static str, u64>,
}

#[derive(Clone, Default)]
struct World(Arc<Mutex<BTreeMap<u16, Server>>>);

impl World {
    fn set(&self, port: u16, state: &Value) {
        let mut servers = self.0.lock().unwrap();
        let server = servers.entry(port).or_default();
        if let Some(answer) = state.get("inventory") {
            server.inventory = answer.clone();
        }
        server.native_models = state["native_models"].clone();
        server.props = state["props"].clone();
        let probes = state.get("probes").unwrap_or(state);
        if let Some(answer) = probes.get("responses") {
            server.responses = answer.clone();
        }
        if let Some(answer) = probes.get("messages") {
            server.messages = answer.clone();
        }
    }
    fn counts(&self, port: u16) -> Value {
        let servers = self.0.lock().unwrap();
        let server = &servers[&port];
        serde_json::json!({
            "models": server.counts.get("models").copied().unwrap_or(0),
            "responses": server.counts.get("responses").copied().unwrap_or(0),
            "messages": server.counts.get("messages").copied().unwrap_or(0),
        })
    }
}

impl HttpTransport for World {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        // The server's own view of the URL: the same normalisation fetch applies.
        let url = url::Url::parse(&request.url).map_err(|_| TransportError::Upstream)?;
        let port = url.port_or_known_default().ok_or(TransportError::Upstream)?;
        let mut servers = self.0.lock().unwrap();
        let reachable = url.scheme() == "http" && url.host_str() == Some("127.0.0.1");
        let server = servers.get_mut(&port).filter(|_| reachable).ok_or(TransportError::Upstream)?;
        let name = url.path().strip_prefix("/v1/").unwrap_or("").to_owned();
        let (key, answer) = match (request.method.as_str(), name.as_str()) {
            ("GET", "models") => ("models", server.inventory.clone()),
            ("GET", _) if url.path() == "/api/v0/models" => ("native_models", server.native_models.clone()),
            ("GET", _) if url.path() == "/props" => ("props", server.props.clone()),
            ("POST", "responses") => ("responses", server.responses.clone()),
            ("POST", "messages") => ("messages", server.messages.clone()),
            _ => return Ok(HttpResponse { status: 404, headers: BTreeMap::new(), body: Vec::new() }),
        };
        *server.counts.entry(key).or_default() += 1;
        let body = match (answer.get("raw"), answer.get("body")) {
            (Some(raw), _) => raw.as_str().unwrap_or("").as_bytes().to_vec(),
            (None, Some(body)) => serde_json::to_vec(body).unwrap(),
            _ => Vec::new(),
        };
        Ok(HttpResponse { status: answer["status"].as_u64().unwrap_or(404) as u16, headers: BTreeMap::new(), body })
    }
}

fn context(world: &World, user_data: &Path, env: BTreeMap<String, String>) -> Context {
    Context::new(user_data.to_path_buf(), env, 1_800_000_000_000, Arc::new(world.clone()), Arc::new(NoCustody)).unwrap()
}

fn environment(case: &Value, user_data: &Path, port: u16) -> (BTreeMap<String, String>, std::path::PathBuf) {
    let fill = |text: &str| text.replace("<port>", &port.to_string());
    let mut env = BTreeMap::from([("PATH".to_owned(), "/usr/bin".to_owned())]);
    let driver = case["driver"].as_str().unwrap_or("lmstudio");
    let key = if driver == "lmstudio" { "CODEVALANCHE_DESKTOP_LMSTUDIO_BASE_URL" } else { "CODEVALANCHE_DESKTOP_OPENAI_COMPATIBLE_LOCAL_BASE_URL" };
    if let Some(value) = case["env"].as_str() {
        env.insert(key.into(), fill(value));
    }
    let declare = case["declare"].as_str().unwrap_or("none");
    let settings_path = if declare == "settingsPath" { user_data.join("custom").join("s.json") } else { user_data.join("settings.json") };
    match declare {
        "userData" => {
            env.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), user_data.to_string_lossy().into_owned());
        }
        "settingsPath" => {
            env.insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), settings_path.to_string_lossy().into_owned());
        }
        _ => {}
    }
    match case["settingsFile"].as_str() {
        Some("present") => {
            std::fs::create_dir_all(settings_path.parent().unwrap()).unwrap();
            std::fs::write(&settings_path, fill(&case["settings"].to_string())).unwrap();
        }
        Some("invalid") => {
            std::fs::create_dir_all(settings_path.parent().unwrap()).unwrap();
            std::fs::write(&settings_path, "{ not json").unwrap();
        }
        _ => {}
    }
    (env, settings_path)
}

/// `.replace(/\/v1\/?$/u, "")`.
fn without_v1(base: &str) -> String {
    let trimmed = base.strip_suffix('/').unwrap_or(base);
    trimmed.strip_suffix("/v1").map(str::to_owned).unwrap_or_else(|| base.to_owned())
}

fn standard_server() -> Value {
    let confirmed = serde_json::json!({"status": 400, "body": {"error": {"type": "invalid_request_error", "message": "model must be a string"}}});
    serde_json::json!({
        "inventory": {"status": 200, "body": {"data": [{"id": "m1"}, {"id": "m2", "loaded_context_length": 8192, "load_id": "L1"}]}},
        "probes": {"responses": confirmed, "messages": confirmed},
    })
}

/// A native slot's configured identity and its managed policy (`enabledForNewRuns`), as the desktop stores them.
fn managed_slot(profile: &Path, slot: &str, id: &str, enabled: bool) {
    let private = private_platform_fixture::permissions;
    std::fs::create_dir_all(profile).unwrap();
    private(profile, 0o700);
    let identities = profile.join("configured-connection-identities");
    std::fs::create_dir_all(&identities).unwrap();
    private(&identities, 0o700);
    let file = identities.join(format!("{slot}.json"));
    std::fs::write(&file, format!("{{\"schemaVersion\":1,\"slot\":\"{slot}\",\"configuredConnectionId\":\"{id}\"}}\n")).unwrap();
    private(&file, 0o600);
    let store = profile.join("managed-connection-configuration");
    std::fs::create_dir_all(&store).unwrap();
    private(&store, 0o700);
    let store_id = "11111111-1111-4111-8111-111111111111";
    let anchor = profile.join("managed-connection-configuration.anchor.json");
    std::fs::write(&anchor, format!("{{\"schemaVersion\":1,\"storeId\":\"{store_id}\"}}\n")).unwrap();
    private(&anchor, 0o600);
    let state = store.join("state.json");
    let entry = serde_json::json!({"connectionId": id, "sourceKey": format!("slot:{slot}"), "revision": 1, "label": null, "enabledForNewRuns": enabled, "detached": false});
    std::fs::write(&state, format!("{}\n", serde_json::json!({"schemaVersion": 1, "storeId": store_id, "entries": [entry], "requests": []}))).unwrap();
    private(&state, 0o600);
}

fn launch_input<'a>(ctx: &'a Context, raw_env: &'a BTreeMap<String, String>, choice: &'a codevalanche_agent_runtime::ports::ModelChoice) -> codevalanche_agent_runtime::provider_routes::launch::LaunchInput<'a> {
    codevalanche_agent_runtime::provider_routes::launch::LaunchInput { ctx, raw_env, choice, workspace_id: "ws", conversation_id: "conversation", run_id: "run", request: &serde_json::Value::Null, projects: None, starter: std::sync::Arc::new(codevalanche_agent_runtime::provider_routes::engine::AdoptOnly), cancelled: &|| false, connections: codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared(), notice: None, cache_authority: None }
}

/// The launch environment alone (a local server run holds no engine).
fn launched(
    route: codevalanche_agent_runtime::provider_routes::launch::Route,
    input: &codevalanche_agent_runtime::provider_routes::launch::LaunchInput<'_>,
) -> codevalanche_agent_runtime::error::AgentResult<BTreeMap<String, String>> {
    codevalanche_agent_runtime::provider_routes::launch::environment(route, input).map(|(env, hold)| {
        assert!(hold.is_none());
        env
    })
}

#[test]
fn local_launch_uses_the_loaded_model_window() {
    use codevalanche_agent_runtime::{ports::ModelChoice, provider_routes::launch};
    use serde_json::json;
    let world = World::default();
    let mut server = standard_server();
    server["inventory"]["body"]["data"] = json!([{"id":"m1"}, {"id":"m2"}]);
    server["native_models"] = json!({"status":200, "body":{"data":[
        {"id":"m1","state":"loaded","loaded_context_length":32768},
        {"id":"m2","state":"loaded","loaded_context_length":8192,"max_context_length":131072}
    ]}});
    world.set(31902, &server);
    let dir = private_platform_fixture::temporary();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let base = "http://127.0.0.1:31902/v1";
    let raw = BTreeMap::from([
        ("HOME".to_owned(), dir.path().join("home").to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_LMSTUDIO_BASE_URL".to_owned(), base.to_owned()),
    ]);
    let ctx = context(&world, &profile, raw.clone());
    let launch_for = |harness: &str| {
        let choice = ModelChoice {
            connection_id: "c".into(), driver_id: "lmstudio".into(), model_id: "m2".into(), harness_id: harness.into(),
        };
        launched(launch::route_of(harness, "lmstudio").unwrap(), &launch_input(&ctx, &raw, &choice)).unwrap()
    };
    let codex = launch_for("codex");
    let config = std::fs::read_to_string(Path::new(&codex["CODEX_HOME"]).join("config.toml")).unwrap();
    assert!(config.lines().any(|line| line == "model_context_window = 8192"));
    assert!(config.lines().any(|line| line == "model_auto_compact_token_limit = 4096"));
    let claude = launch_for("claude-code");
    assert_eq!(claude["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "8192");
    assert_eq!(claude["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], "8192");
    assert_eq!(claude["CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS"], "4096");
    assert_eq!(claude["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "4096");

    server["native_models"]["body"]["data"][1]["loaded_context_length"] = json!(4096);
    world.set(31902, &server);
    let smaller = launch_for("claude-code");
    assert_eq!(smaller["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "4096");
    assert_eq!(smaller["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "2048");
    assert_eq!(smaller["CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS"], "2048");

    server["native_models"]["body"]["data"][1]["state"] = json!("not-loaded");
    world.set(31902, &server);
    assert_eq!(local_server_launch(&ctx, "lmstudio", "m2", "messages").unwrap().effective_window(base), None);
}

#[test]
fn compatible_launch_reads_only_the_selected_model_capacity() {
    use serde_json::json;
    let world = World::default();
    let dir = private_platform_fixture::temporary();
    let base = "http://127.0.0.1:31903";
    let driver = "openai-compatible-local";
    let ctx = context(&world, dir.path(), BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_OPENAI_COMPATIBLE_LOCAL_BASE_URL".into(), base.into()),
    ]));
    let window = |rows: Value, props: Value| {
        let mut server = standard_server();
        server["inventory"]["body"]["data"] = rows;
        server["props"] = json!({"status":200,"body":props});
        world.set(31903, &server);
        let admitted = local_server_launch(&ctx, driver, "m2", "responses").unwrap();
        assert_eq!(admitted.effective_window("http://127.0.0.1:31904"), None);
        admitted.effective_window(base)
    };
    let props = json!({"default_generation_settings":{"n_ctx":4096}});
    assert_eq!(window(json!([{"id":"m1"},{"id":"m2","max_model_len":16384}]), props.clone()), Some(16384));
    assert_eq!(window(json!([{"id":"m2"}]), props.clone()), Some(4096));
    assert_eq!(window(json!([{"id":"m1"},{"id":"m2"}]), props), None);
    assert_eq!(window(json!([{"id":"m2"}]), json!({"model_alias":"m1","n_ctx":8192})), None);
    assert_eq!(window(json!([{"id":"m2","max_model_len":0}]), json!({"n_ctx":-1})), None);
}

#[test]
fn external_claude_uses_the_selected_model_for_auxiliary_calls() {
    use codevalanche_agent_runtime::{ports::ModelChoice, provider_routes::launch};
    let world = World::default();
    let port = 31_902;
    world.set(port, &standard_server());
    let dir = private_platform_fixture::temporary();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let raw = BTreeMap::from([
        ("PATH".to_owned(), "/usr/bin".to_owned()),
        ("HOME".to_owned(), dir.path().join("home").to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_LMSTUDIO_BASE_URL".to_owned(), format!("http://127.0.0.1:{port}")),
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL".to_owned(), "other".to_owned()),
    ]);
    let ctx = context(&world, &profile, raw.clone());
    for model in ["m1", "m2"] {
        let choice = ModelChoice { connection_id: "c".into(), driver_id: "lmstudio".into(),
            model_id: model.into(), harness_id: "claude-code".into() };
        let route = launch::route_of("claude-code", "lmstudio").unwrap();
        let env = launched(route, &launch_input(&ctx, &raw, &choice)).unwrap();
        for name in ["ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"] {
            assert_eq!(env.get(name).map(String::as_str), Some(model), "{name}");
        }
        if model == "m2" {
            assert_eq!(env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "8192");
        }
    }
}

#[test]
fn grok_codex_home_selects_responses() {
    use codevalanche_agent_runtime::{ports::ModelChoice, provider_routes::launch};
    let dir = private_platform_fixture::temporary();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let raw = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), profile.to_string_lossy().into_owned()),
        ("XAI_API_KEY".into(), "synthetic-gateway-token".into()),
    ]);
    let ctx = context(&World::default(), &profile, raw.clone());
    let choice = ModelChoice {
        connection_id: "codevalanche-secret://grok".into(),
        driver_id: "grok".into(),
        model_id: "grok-4.5".into(),
        harness_id: "codex".into(),
    };
    let mut input = launch_input(&ctx, &raw, &choice);
    input.connections = Arc::new(codevalanche_ai_connections::connections_runtime::RuntimeAuthority::new());
    let route = launch::route_of(&choice.harness_id, &choice.driver_id).unwrap();
    let env = launched(route, &input).unwrap();
    let home = Path::new(&env["CODEX_HOME"]);
    assert!(home.starts_with(profile.join("codex-local-homes")));
    let config = std::fs::read_to_string(home.join("config.toml")).unwrap();
    for line in [
        "model = \"grok-4.5\"",
        "base_url = \"https://api.x.ai/v1\"",
        "env_key = \"XAI_API_KEY\"",
        "wire_api = \"responses\"",
    ] {
        assert!(config.lines().any(|actual| actual == line), "missing {line}");
    }
    assert!(!config.contains("synthetic-gateway-token"));
    assert_eq!(env["XAI_API_KEY"], "synthetic-gateway-token");
}

#[test]
fn meta_codex_home_selects_metas_own_responses_endpoint() {
    use codevalanche_agent_runtime::{ports::ModelChoice, provider_routes::launch};
    let dir = private_platform_fixture::temporary();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let raw = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), profile.to_string_lossy().into_owned()),
        ("META_API_KEY".into(), "synthetic-gateway-token".into()),
    ]);
    let ctx = context(&World::default(), &profile, raw.clone());
    let choice = ModelChoice {
        connection_id: "codevalanche-secret://meta".into(),
        driver_id: "meta".into(),
        model_id: "muse-spark-1.3".into(),
        harness_id: "codex".into(),
    };
    let mut input = launch_input(&ctx, &raw, &choice);
    input.connections = Arc::new(codevalanche_ai_connections::connections_runtime::RuntimeAuthority::new());
    let route = launch::route_of(&choice.harness_id, &choice.driver_id).unwrap();
    let env = launched(route, &input).unwrap();
    let config = std::fs::read_to_string(Path::new(&env["CODEX_HOME"]).join("config.toml")).unwrap();
    for line in [
        "model = \"muse-spark-1.3\"",
        "base_url = \"https://api.meta.ai/v1\"",
        "env_key = \"META_API_KEY\"",
        "wire_api = \"responses\"",
    ] {
        assert!(config.lines().any(|actual| actual == line), "missing {line}");
    }
    assert!(!config.contains("synthetic-gateway-token"));
    assert_eq!(env["META_API_KEY"], "synthetic-gateway-token");
}

#[test]
fn openrouter_codex_home_keeps_the_alias_and_sends_the_key_only_by_name() {
    use codevalanche_agent_runtime::{ports::ModelChoice, provider_routes::launch};
    let dir = private_platform_fixture::temporary();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let raw = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), profile.to_string_lossy().into_owned()),
        ("OPENROUTER_API_KEY".into(), "synthetic-gateway-token".into()),
    ]);
    let ctx = context(&World::default(), &profile, raw.clone());
    let choice = ModelChoice {
        connection_id: "codevalanche-secret://openrouter".into(),
        driver_id: "openrouter".into(),
        model_id: "~z-ai/glm-latest:free".into(),
        harness_id: "codex".into(),
    };
    let mut input = launch_input(&ctx, &raw, &choice);
    input.connections = Arc::new(codevalanche_ai_connections::connections_runtime::RuntimeAuthority::new());
    let route = launch::route_of(&choice.harness_id, &choice.driver_id).unwrap();
    let env = launched(route, &input).unwrap();
    let config = std::fs::read_to_string(Path::new(&env["CODEX_HOME"]).join("config.toml")).unwrap();
    for line in [
        "model = \"~z-ai/glm-latest:free\"",
        "base_url = \"https://openrouter.ai/api/v1\"",
        "env_key = \"OPENROUTER_API_KEY\"",
        "wire_api = \"responses\"",
    ] {
        assert!(config.lines().any(|actual| actual == line), "missing {line}");
    }
    assert!(!config.contains("synthetic-gateway-token"));
    assert_eq!(env["OPENROUTER_API_KEY"], "synthetic-gateway-token");
}

#[test]
fn local_server_runs_get_an_isolated_home_pointing_at_the_server() {
    use codevalanche_agent_runtime::{ports::ModelChoice, provider_routes::launch};
    let world = World::default();
    let port = 31_900;
    world.set(port, &standard_server());
    let dir = private_platform_fixture::temporary();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let base = format!("http://127.0.0.1:{port}");
    let raw = BTreeMap::from([
        ("PATH".to_owned(), "/usr/bin".to_owned()),
        ("HOME".to_owned(), dir.path().join("home").to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_LMSTUDIO_BASE_URL".to_owned(), base.clone()),
        ("OPENAI_API_KEY".to_owned(), "sk-person-fixture".to_owned()),
        ("MY_OWN_VARIABLE".to_owned(), "mine".to_owned()),
    ]);
    let ctx = context(&world, &profile, raw.clone());
    let choice = |harness: &str, model: &str| ModelChoice { connection_id: "c".into(), driver_id: "lmstudio".into(), model_id: model.into(), harness_id: harness.into() };

    // Without a model the refusal is its code, in `message` too.
    let unchosen = choice("claude-code", "");
    let refused = launched(launch::route_of("claude-code", "lmstudio").unwrap(), &launch_input(&ctx, &raw, &unchosen)).err().unwrap();
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("ambiguous_model", "ambiguous_model"));

    // Codex: a generated home that names the server, with the loaded window.
    let codex = choice("codex", "m2");
    let env = launched(launch::route_of("codex", "lmstudio").unwrap(), &launch_input(&ctx, &raw, &codex)).unwrap();
    let home = std::path::PathBuf::from(&env["CODEX_HOME"]);
    assert!(home.starts_with(profile.join("codex-local-homes")), "{home:?}");
    let config = std::fs::read_to_string(home.join("config.toml")).unwrap();
    for line in [
        "model = \"m2\"",
        "model_context_window = 8192",
        "model_auto_compact_token_limit = 4096",
        &format!("base_url = \"{base}/v1\""),
        "wire_api = \"responses\"",
        "env_key = \"CODEVALANCHE_LOCAL_ENGINE_API_KEY\"",
    ] {
        assert!(config.contains(line), "{line}: {config}");
    }
    assert_eq!(env["CODEVALANCHE_LOCAL_ENGINE_API_KEY"], "codevalanche-local-no-auth");
    assert_eq!(env["MY_OWN_VARIABLE"], "mine");
    assert!(env["NO_PROXY"].contains("127.0.0.1"), "{env:?}");
    assert!(!config.contains("sk-person-fixture") && !env.contains_key("CODEVALANCHE_DESKTOP_USER_DATA_DIR"), "{env:?}");

    // Claude Code: `/v1` is Claude's to add; the same window as its budget.
    let claude = choice("claude-code", "m2");
    let env = launched(launch::route_of("claude-code", "lmstudio").unwrap(), &launch_input(&ctx, &raw, &claude)).unwrap();
    assert_eq!(env["ANTHROPIC_BASE_URL"], base);
    assert_eq!(env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "8192");
    assert_eq!(env["ANTHROPIC_API_KEY"], "codevalanche-local-no-auth");

    // The server's own refusals reach the run under Node's codes and words.
    let absent = choice("codex", "gone");
    let refused = launched(launch::route_of("codex", "lmstudio").unwrap(), &launch_input(&ctx, &raw, &absent)).unwrap_err();
    assert_eq!(refused.code, "local_server_model_unavailable");
    assert_eq!(refused.message, "The exact selected model is no longer offered by this local server.");
    // A managed connection is not a local server's, and an empty model is not a model.
    // The server's managed connection: refused once its policy stops allowing new tasks, launched otherwise.
    let slot_id = "cvconn_00000001-0000-4000-8000-000000000002";
    let managed = ModelChoice { connection_id: slot_id.into(), ..codex.clone() };
    managed_slot(&profile, "lmstudio", slot_id, false);
    let refused = launched(launch::route_of("codex", "lmstudio").unwrap(), &launch_input(&ctx, &raw, &managed)).unwrap_err();
    assert_eq!(refused.code, "managed_connection_new_run_unavailable");
    managed_slot(&profile, "lmstudio", slot_id, true);
    assert!(launched(launch::route_of("codex", "lmstudio").unwrap(), &launch_input(&ctx, &raw, &managed)).is_ok());
    let empty = choice("codex", "");
    assert_eq!(launched(launch::route_of("codex", "lmstudio").unwrap(), &launch_input(&ctx, &raw, &empty)).unwrap_err().code, "codex_cli_exact_binding_required");
}

/// V16: a run on the person's own model server is told of that server, and of
/// nothing the app keeps for itself.
#[test]
#[cfg(unix)]
fn a_local_servers_run_holds_nothing_the_app_keeps_for_itself() {
    use codevalanche_agent_runtime::{ports::ModelChoice, provider_routes::launch};
    let world = World::default();
    let port = 31_901;
    world.set(port, &standard_server());
    let dir = private_platform_fixture::temporary();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let raw = child_witness::inside_the_app(&BTreeMap::from([
        ("PATH".to_owned(), "/usr/bin".to_owned()),
        ("HOME".to_owned(), dir.path().join("home").to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_LMSTUDIO_BASE_URL".to_owned(), format!("http://127.0.0.1:{port}")),
    ]));
    let ctx = context(&world, &profile, raw.clone());
    for harness in ["codex", "claude-code"] {
        let choice = ModelChoice { connection_id: "c".into(), driver_id: "lmstudio".into(), model_id: "m2".into(), harness_id: harness.into() };
        let env = launched(launch::route_of(harness, "lmstudio").unwrap(), &launch_input(&ctx, &raw, &choice)).unwrap();
        assert!(!env.values().any(|value| value == "synthetic-app-marker"), "{harness}: an app value travelled");
        // The engine's own entries, by contract; Claude Code reads its placeholder key.
        let allowed = |name: &str| name.starts_with("CODEVALANCHE_LOCAL_") || harness == "claude-code" && name == "ANTHROPIC_API_KEY";
        let extra: Vec<_> = child_witness::reached(&env, &[]).into_iter().filter(|name| !allowed(name)).collect();
        assert!(extra.is_empty(), "{harness} was handed {extra:?}");
    }
}
