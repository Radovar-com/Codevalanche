//! Audit of the local-model and API-key routes (L5a/L5b), 2026-11-07.
//!
//! Every test here was written red against a real defect, then the code was
//! repaired until it passed. Each one names the scenario a person can hit.
use codevalanche_agent_runtime::provider_routes::engine::{
    self,
    control::Recovery,
    lifecycle::{self, ActionOutcome, InferenceRuntime, LifecycleDeps},
    RuntimeState, StatusRead,
};
use codevalanche_ai_connections::{local_ai::LifecycleModel, HttpRequest, HttpResponse, HttpTransport, TransportError};
use codevalanche_loopback_http::proof;
use serde_json::json;
use std::{
    cell::Cell,
    path::{Path, PathBuf},
    sync::Mutex,
};

/// A port no other suite registers an identity key for.
const PORT: u16 = 11_893;
const IDENTITY_KEY: &str = "synthetic-identity-key-for-the-audit-engine-000001";
const TOKEN: &str = "synthetic-engine-token-audit-0001";
const TAG: &str = "gemma3:27b";
const LABEL: &str = "Gemma 3 27B";

fn base() -> String {
    format!("http://127.0.0.1:{PORT}")
}

struct Sandbox {
    _dir: tempfile::TempDir,
    root: PathBuf,
}
/// An engine root holding a well-formed lock for `PORT`.
fn sandbox() -> Sandbox {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("user-data").join("codevalanche-engine");
    std::fs::create_dir_all(&root).unwrap();
    let lock = json!({
        "pid": 4242, "port": PORT, "generation": 3, "processStartedAtMs": 1_700_000_000_000u64,
        "token": TOKEN, "startedAt": "2026-11-07T00:00:00.000Z", "script": "engine-control",
        "engineName": "node-llama-cpp", "executable": "/synthetic/engine-control", "executableIdentity": "100:200",
    });
    std::fs::write(root.join("engine.lock"), serde_json::to_vec(&lock).unwrap()).unwrap();
    Sandbox { _dir: dir, root }
}

/// The managed engine: it proves its identity, and then a Start of a big model
/// keeps loading past the client's own action deadline (the transport times out).
struct SlowLoadingEngine {
    seen: Mutex<Vec<String>>,
}
impl SlowLoadingEngine {
    fn new() -> Self {
        proof::register_key(PORT, IDENTITY_KEY);
        Self { seen: Mutex::new(Vec::new()) }
    }
}
impl HttpTransport for SlowLoadingEngine {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        if let Some(challenge) = request.headers.get(proof::CHALLENGE_HEADER) {
            let headers = [(proof::PROOF_HEADER.to_owned(), proof::proof(IDENTITY_KEY, challenge))].into_iter().collect();
            return Ok(HttpResponse { status: 401, headers, body: br#"{"error":"engine_unauthorized"}"#.to_vec() });
        }
        let path = request.url.strip_prefix(&base()).unwrap_or(&request.url).to_owned();
        self.seen.lock().unwrap().push(format!("{} {path}", request.method));
        assert_eq!(request.headers.get(engine::TOKEN_HEADER).map(String::as_str), Some(TOKEN));
        match path.as_str() {
            // 27 GB from a slow disk: still loading when our 120 s run out.
            // A Stop that times out is still an engine that did not answer.
            "/api/runtime/start" | "/api/runtime/stop" => Err(TransportError::Timeout),
            "/api/runtime/status" => Ok(HttpResponse {
                status: 200,
                headers: Default::default(),
                body: serde_json::to_vec(&json!({"runtime": {"status": "starting", "tag": TAG, "modelReady": false, "generation": 3}})).unwrap(),
            }),
            other => panic!("unexpected engine path {other}"),
        }
    }
}

// ---------------------------------------------------------------------------
// BUG 1: a Start that outlives the client's deadline was read as a dead engine.
// ---------------------------------------------------------------------------

/// Node (`sendCodevalancheDesktopLocalAiRuntimeAction`): when OUR clock runs
/// out on a Start, the engine was reached and is still loading. The answer is
/// "accepted, still starting" (202 `codevalanche_local_engine_start_pending`),
/// never "unreachable".
#[test]
fn a_start_that_outlives_the_client_deadline_is_pending_not_unreachable() {
    let sb = sandbox();
    let engine = SlowLoadingEngine::new();
    let outcome = engine::send_action(&engine, &base(), &sb.root, "start", &engine::start_body(TAG, false));
    assert!(outcome.ok, "a slow Start is accepted, not failed: {outcome:?}");
    assert_eq!(outcome.status, 202);
    assert_eq!(outcome.code.as_deref(), Some(lifecycle::START_PENDING));
    assert!(outcome.runtime.engine_reachable, "the engine answered the challenge and is still working");
    assert_eq!(outcome.runtime.status, "starting");
    assert_eq!(outcome.runtime.status_read, StatusRead::TimedOut);
    // A timeout on anything but a Start is still an unreachable engine.
    let shutdown = engine::send_action(&engine, &base(), &sb.root, "stop", &json!({}));
    assert!(!shutdown.ok);
    assert_eq!(shutdown.code.as_deref(), Some("codevalanche_local_engine_unreachable"));
}

/// The run's Start over the live engine path, with a recovery that counts how
/// often it was asked to replace the engine.
struct RunStart<'a> {
    transport: &'a SlowLoadingEngine,
    root: &'a Path,
    recoveries: Cell<u32>,
}
impl LifecycleDeps for RunStart<'_> {
    fn model(&self, _: &str) -> Option<LifecycleModel> {
        Some(LifecycleModel { tag: TAG.into(), model_id: format!("creator-local:{TAG}"), label: LABEL.into(), size_bytes: None, blocked_reason: None, download_incomplete: None })
    }
    fn read(&self) -> RuntimeState {
        engine::read_state(self.transport, &base(), self.root)
    }
    fn send_start(&self, tag: &str, replan: bool) -> ActionOutcome {
        engine::send_action(self.transport, &base(), self.root, "start", &engine::start_body(tag, replan))
    }
    fn inference_runtime(&self) -> InferenceRuntime {
        InferenceRuntime { status: "ready", installable: false, reason: None }
    }
    fn recover(&self) -> Recovery {
        self.recoveries.set(self.recoveries.get() + 1);
        // What a real crash recovery answers when the "dead" engine is in fact
        // alive and holding the port.
        Recovery {
            recovered: false,
            reclamation: engine::control::Reclamation {
                ownership: engine::control::Ownership::Absent,
                reclaimed: false,
                spawnable: false,
                removal_error: None,
                next_generation: None,
            },
            message: "The Codevalanche local engine is not reachable.".into(),
            error: Some("codevalanche_local_engine_unreachable"),
            status: 503,
        }
    }
    fn restart_for_inference_runtime(&self) -> Result<(), String> {
        panic!("the inference runtime is ready; nothing to refresh")
    }
}

/// Node (`executeCodevalancheDesktopLocalAiRuntimeLifecycleAction`): "Running
/// dead-engine recovery here would try to replace a healthy process." A Gemma
/// 27B that takes longer than 120 s to load must not trigger crash recovery and
/// must not fail the run as `codevalanche_local_engine_unreachable`.
#[test]
fn a_slow_model_load_never_triggers_crash_recovery() {
    let sb = sandbox();
    let engine = SlowLoadingEngine::new();
    let deps = RunStart { transport: &engine, root: &sb.root, recoveries: Cell::new(0) };
    let result = lifecycle::start_model(&format!("creator-local:{TAG}"), false, &deps);
    assert_eq!(deps.recoveries.get(), 0, "a healthy, loading engine was handed to crash recovery");
    assert!(result.ok, "the Start was accepted: {result:?}");
    assert_eq!(result.status, 202);
    assert_eq!(result.error, None);
    assert_eq!(result.message, format!("{LABEL} is still loading. A large model can take a few minutes."));
    assert_eq!(result.runtime.tag.as_deref(), Some(TAG), "the row names the model being loaded");
    assert_eq!(result.runtime.status, "starting");
}

// ---------------------------------------------------------------------------
// BUG 2: a failed Claude Code turn over a vendor gateway (DeepSeek, Z.ai,
// Moonshot) or the person's own local server (LM Studio, OpenAI-compatible)
// could not be filed: the filing knew only the subscription, the Anthropic key
// and the managed engine, so the run owner answered `native_plan_route_unported`
// instead of the CLI's real reason (a wrong or expired key, no credit, a local
// server that stopped mid-run).
// ---------------------------------------------------------------------------
use codevalanche_agent_runtime::runtime::claude_failure::{self as cf, ChildReport, CredentialRoute};

#[test]
fn every_claude_code_route_the_planner_admits_has_a_filing_route() {
    for driver in ["deepseek", "zai", "moonshot"] {
        assert_eq!(cf::filing_route(driver).map(|(route, _)| route), Some(CredentialRoute::VendorApiGateway), "{driver}");
    }
    for driver in ["lmstudio", "openai-compatible-local"] {
        assert_eq!(cf::filing_route(driver), Some((CredentialRoute::LocalServer, None)), "{driver}");
    }
    // The routes that were already filed keep their routes and labels.
    assert_eq!(cf::filing_route("anthropic-cli"), Some((CredentialRoute::Subscription, Some("Anthropic"))));
    assert_eq!(cf::filing_route("anthropic"), Some((CredentialRoute::AnthropicApiKey, Some("Anthropic"))));
    assert_eq!(cf::filing_route("creator-local"), Some((CredentialRoute::LocalEngine, None)));
    // A Codex gateway is not a Claude Code route.
    assert_eq!(cf::filing_route("grok"), None);
    assert_eq!(cf::filing_route("meta"), None);
}

fn failed(stderr: &str) -> ChildReport {
    ChildReport { exit_code: 1, stream_bound: true, stderr_tail: stderr.into(), ..Default::default() }
}

/// A wrong or expired DeepSeek key: the vendor's 401 is a credential refusal,
/// and never recorded as the person's Anthropic subscription sign-in.
#[test]
fn a_wrong_gateway_key_is_filed_as_a_credential_refusal_not_an_unported_route() {
    let (route, label) = cf::filing_route("deepseek").expect("DeepSeek is a Claude Code route");
    let filed = cf::file_settled_child_labelled(
        &failed("API Error: 401 {\"error\":{\"message\":\"Authentication Fails, Your api key: ****abcd is invalid\",\"type\":\"authentication_error\"}}"),
        route,
        label,
        None,
        true,
    );
    assert_eq!(filed.code, "claude_cli_not_signed_in");
    assert!(!filed.sign_in_refused, "a vendor key refusal is not the Anthropic subscription's sign-in");
}

/// Q83 on a gateway: the vendor is named, so "no credit" reads as the vendor's.
#[test]
fn a_gateway_out_of_credit_names_the_vendor() {
    let (route, label) = cf::filing_route("deepseek").unwrap();
    assert_eq!(label, Some("DeepSeek"));
    let filed = cf::file_settled_child_labelled(&failed("API Error: 402 {\"error\":{\"message\":\"Insufficient Balance\"}}"), route, label, None, true);
    assert_eq!(filed.code, "claude_cli_provider_no_credit");
    assert_eq!(
        filed.message,
        "DeepSeek refused the request because the account has no credit left. Add credit to that account, or choose another model."
    );
    let (route, label) = cf::filing_route("zai").unwrap();
    let filed = cf::file_settled_child_labelled(&failed("API Error: 429 Insufficient balance or no resource package. Please recharge."), route, label, None, true);
    assert_eq!(filed.code, "claude_cli_provider_no_credit");
    assert!(filed.message.starts_with("Z.ai refused the request"), "{}", filed.message);
}

/// LM Studio stopped in the middle of a turn: the run says the local server is
/// unavailable, not that the route was never ported.
#[test]
fn a_local_server_stopped_mid_turn_is_filed_as_unavailable() {
    let (route, label) = cf::filing_route("lmstudio").unwrap();
    let filed = cf::file_settled_child_labelled(&failed("API Error: Connection error. fetch failed ECONNREFUSED 127.0.0.1:1234"), route, label, None, true);
    assert_eq!(filed.code, "claude_cli_local_server_unavailable");
}

// ---------------------------------------------------------------------------
// BUG 3: a start that loses to the engine this app already runs wiped that
// engine's identity key. Two identity probes timing out on a busy machine (a
// big Gemma loading, swap thrashing) sent `ensure_started` to spawn a second
// control plane; the spawn registered a NEW per-launch key for the port, the
// newcomer could not bind the port and exited, and the failure then forgot the
// port's key altogether. From then on the healthy engine could never prove
// itself again: every local run was refused as "not running" and every later
// start spawned another doomed control plane, until the app restarted.
// ---------------------------------------------------------------------------
mod start_race {
    use codevalanche_agent_runtime::provider_routes::engine::{
        self,
        control::{ControlChild, ControlConfig, EngineControl, Spawner},
    };
    use codevalanche_ai_connections::{HttpRequest, HttpResponse, HttpTransport, TransportError};
    use codevalanche_loopback_http::proof;
    use serde_json::json;
    use std::{
        collections::BTreeMap,
        path::{Path, PathBuf},
        sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc, Mutex,
        },
        time::Duration,
    };

    const PORT: u16 = 11_894;
    const TOKEN: &str = "synthetic-engine-token-audit-0003";

    // The engine writes its own start and its own executable; a record whose process is another one is a stranger's.
    fn started_at_ms() -> u64 {
        static STARTED: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
        *STARTED.get_or_init(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64)
    }
    fn lock_json(executable: &Path) -> serde_json::Value {
        json!({
            "pid": std::process::id(), "port": PORT, "generation": 3, "processStartedAtMs": started_at_ms(),
            "token": TOKEN, "startedAt": "2026-11-07T00:00:00.000Z", "script": "engine-control",
            "engineName": "node-llama-cpp", "executable": executable.to_string_lossy(), "executableIdentity": "unavailable",
        })
    }

    /// The engine this app started: it holds the per-launch key it was given,
    /// and while `stalled` its loopback door does not answer in time.
    struct Engine {
        key: Mutex<Option<String>>,
        stalled: AtomicBool,
        executable: PathBuf,
    }
    impl HttpTransport for Engine {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            if self.stalled.load(Ordering::SeqCst) {
                return Err(TransportError::Timeout);
            }
            let path = request.url.strip_prefix(&format!("http://127.0.0.1:{PORT}")).unwrap_or(&request.url).to_owned();
            if let Some(challenge) = request.headers.get(proof::CHALLENGE_HEADER) {
                let mut headers = BTreeMap::new();
                if let Some(key) = self.key.lock().unwrap().as_deref() {
                    headers.insert(proof::PROOF_HEADER.to_owned(), proof::proof(key, challenge));
                }
                return Ok(HttpResponse { status: 401, headers, body: br#"{"error":"engine_unauthorized"}"#.to_vec() });
            }
            if path == "/api/health" && request.headers.get(engine::TOKEN_HEADER).map(String::as_str) == Some(TOKEN) {
                let health = json!({"ok": true, "engineName": "node-llama-cpp", "pid": std::process::id(), "generation": 3,
                    "processStartedAtMs": started_at_ms(), "executable": self.executable.to_string_lossy(), "executableIdentity": "unavailable"});
                return Ok(HttpResponse { status: 200, headers: Default::default(), body: serde_json::to_vec(&health).unwrap() });
            }
            Ok(HttpResponse { status: 401, headers: Default::default(), body: br#"{"error":"engine_unauthorized"}"#.to_vec() })
        }
    }

    struct Child {
        exited: Option<String>,
    }
    impl ControlChild for Child {
        fn pid(&self) -> u32 {
            std::process::id()
        }
        fn exit_description(&mut self) -> Option<String> {
            self.exited.clone()
        }
        fn stderr_tail(&self) -> Vec<String> {
            self.exited.iter().map(|_| "error: port 11894 is already in use".to_owned()).collect()
        }
        fn terminate(&mut self) {}
        fn kill(&mut self) {}
    }

    /// The first spawn is the engine (it takes the key and writes its lock);
    /// every later spawn loses the port to it and exits at once.
    struct Spawns {
        engine: Arc<Engine>,
        root: PathBuf,
        count: AtomicUsize,
    }
    impl Spawner for Spawns {
        fn spawn(&self, _: &Path, _: &Path, env: &BTreeMap<String, String>) -> std::io::Result<Box<dyn ControlChild>> {
            if self.count.fetch_add(1, Ordering::SeqCst) == 0 {
                *self.engine.key.lock().unwrap() = env.get(proof::KEY_ENV).cloned();
                std::fs::create_dir_all(&self.root).unwrap();
                std::fs::write(self.root.join("engine.lock"), serde_json::to_vec(&lock_json(&self.engine.executable)).unwrap()).unwrap();
                return Ok(Box::new(Child { exited: None }));
            }
            Ok(Box::new(Child { exited: Some("exit code 1".into()) }))
        }
    }

    #[test]
    fn a_failed_second_start_never_strands_the_engine_this_app_already_runs() {
        let dir = tempfile::tempdir().unwrap();
        // This process stands for the engine.
        let executable = std::env::current_exe().unwrap();
        let user_data = dir.path().join("user-data");
        let root = user_data.join("codevalanche-engine");
        let engine = Arc::new(Engine { key: Mutex::new(None), stalled: AtomicBool::new(false), executable: executable.clone() });
        let spawns = Arc::new(Spawns { engine: engine.clone(), root: root.clone(), count: AtomicUsize::new(0) });
        let env: BTreeMap<String, String> = [
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", user_data.to_string_lossy().into_owned()),
            ("CODEVALANCHE_MANAGED_ENGINE_PORT", PORT.to_string()),
            (engine::control::EXECUTABLE_ENV, executable.to_string_lossy().into_owned()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v))
        .collect();
        let mut config = ControlConfig::new(env, dir.path().to_path_buf(), engine.clone());
        config.spawner = spawns.clone();
        config.log = Arc::new(|_: &str| {});
        config.ready_timeout = Duration::from_millis(300);
        config.ready_poll = Duration::from_millis(5);
        config.stop_grace = Duration::from_millis(10);
        let control = EngineControl::new(config);
        let base = format!("http://127.0.0.1:{PORT}");

        // The app starts its engine; it proves itself and is adopted.
        control.ensure_started().expect("the engine starts");
        assert!(control.trusted());
        assert_eq!(engine::client_token(engine.as_ref(), &base, &root).as_deref(), Some(TOKEN));

        // The machine stalls: the engine misses its identity probes, so a
        // second control plane is tried; it loses the port and exits.
        engine.stalled.store(true, Ordering::SeqCst);
        assert!(control.ensure_started().is_err(), "the second control plane could not take the port");
        assert_eq!(spawns.count.load(Ordering::SeqCst), 2);

        // The stall passes. The engine never stopped; it must be trusted again.
        engine.stalled.store(false, Ordering::SeqCst);
        assert!(control.trusted(), "the engine this app started can no longer prove its identity");
        assert_eq!(
            engine::client_token(engine.as_ref(), &base, &root).as_deref(),
            Some(TOKEN),
            "every local run would be refused as engine not running"
        );
        control.ensure_started().expect("the running engine is adopted again");
        assert_eq!(spawns.count.load(Ordering::SeqCst), 2, "no further doomed control plane is spawned");
        drop(control);
        proof::forget_key(PORT);
    }
}

// ---------------------------------------------------------------------------
// BUG 4: Codex over the person's own OpenAI API key (the legacy alias, no
// managed lease) ran in the person's own `~/.codex`. The run logs the key in
// through `account/login/start {type: apiKey}`, and nothing told that home to
// keep the login in memory, so the key could be stored in the person's Codex
// home and replace their ChatGPT sign-in there. Node prepares the isolated
// `codex-api-key-homes/<sha256(key)>` home (ephemeral credential storage) on
// both the leased and the ambient route, and never hands the child the
// person's `OPENAI_BASE_URL` / `CODEX_API_KEY` (the key would follow a base
// URL the person set for some other tool).
// ---------------------------------------------------------------------------
mod codex_api_key_home {
    use codevalanche_agent_runtime::{
        ports::ModelChoice,
        provider_routes::{
            engine::AdoptOnly,
            launch::{launch, route_of, LaunchInput},
        },
    };
    use codevalanche_ai_connections::{
        connections_runtime::{legacy_alias, RuntimeAuthority},
        Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
    };
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use std::{collections::BTreeMap, path::Path, sync::Arc};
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

    const KEY: &str = "sk-synthetic-ambient-openai-key-audit";
    const MANAGED_KEY: &str = "sk-synthetic-managed-openai-key-audit";
    const OPENAI: &str = "cvconn_00000002-0000-4000-8000-000000000002";
    const CHATGPT_SIGN_IN: &str = "{\"auth_mode\":\"chatgpt\",\"tokens\":{\"account_id\":\"acct-synthetic\"}}";

    struct World {
        _dir: tempfile::TempDir,
        root: std::path::PathBuf,
        env: BTreeMap<String, String>,
        ctx: Context,
    }
    fn world() -> World {
        let dir = tempfile::tempdir().unwrap();
        let root = app_folder(dir.path());
        let shared = root.join("home").join(".codex");
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::create_dir_all(root.join("user-data")).unwrap();
        std::fs::write(shared.join("auth.json"), CHATGPT_SIGN_IN).unwrap();
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let env: BTreeMap<String, String> = [
            ("PATH", "/usr/bin".to_owned()),
            ("HOME", text(&root.join("home"))),
            ("USERPROFILE", text(&root.join("home"))),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", text(&root.join("user-data"))),
            // What `bind_codex_home` names for a program with no saved profile.
            ("CODEX_HOME", text(&shared)),
            ("OPENAI_API_KEY", KEY.to_owned()),
            // The person's own settings for other tools.
            ("OPENAI_BASE_URL", "https://proxy.example.invalid/v1".to_owned()),
            ("CODEX_API_KEY", "sk-synthetic-other-tool".to_owned()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v))
        .collect();
        let ctx = Context::new(root.join("user-data"), env.clone(), 1_800_000_000_000, Arc::new(Offline), Arc::new(NoCustody)).unwrap();
        World { _dir: dir, root, env, ctx }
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
    fn assert_isolated(world: &World, env: &BTreeMap<String, String>, expected_home: &Path, key: &str) {
        assert_eq!(Path::new(&env["CODEX_HOME"]), expected_home, "the run must not log the key into the person's own Codex home");
        let config = std::fs::read_to_string(expected_home.join("config.toml")).expect("the API-key home is prepared");
        assert!(config.contains("cli_auth_credentials_store = \"ephemeral\""), "{config}");
        assert!(config.contains("forced_login_method = \"api\""), "{config}");
        // The plan's stdin login reads the selected key; nothing else rides along.
        assert_eq!(env["OPENAI_API_KEY"], key);
        assert!(!env.contains_key("OPENAI_BASE_URL"), "the key would follow a base URL set for another tool");
        assert!(!env.contains_key("CODEX_API_KEY"));
        assert_nowhere_on_disk(&world.root, key);
        assert_eq!(std::fs::read_to_string(world.root.join("home").join(".codex").join("auth.json")).unwrap(), CHATGPT_SIGN_IN);
    }

    #[test]
    fn an_ambient_openai_key_runs_codex_in_its_own_ephemeral_home() {
        let world = world();
        let authority = Arc::new(RuntimeAuthority::new());
        let chosen = ModelChoice {
            connection_id: legacy_alias("openai").expect("the legacy alias"),
            driver_id: "openai".into(),
            model_id: "gpt-5.5".into(),
            harness_id: "codex".into(),
        };
        let launched = launch(route_of("codex", "openai"), &input(&world, &chosen, &authority)).expect("launched");
        assert!(launched.connection.as_ref().is_some_and(|run| run.lease().is_none()), "the ambient key is watched, unleased");
        let scope: String = Sha256::digest(KEY.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        let expected = world.root.join("user-data").join("codex-api-key-homes").join(scope);
        assert_isolated(&world, &launched.env, &expected, KEY);
    }

    #[test]
    fn a_managed_openai_key_never_follows_the_persons_base_url() {
        let world = world();
        let authority = Arc::new(RuntimeAuthority::new());
        let incarnation = authority.apply(&json!({"operation": "challenge"}))["incarnationId"].as_str().unwrap().to_owned();
        let frame = json!({"operation": "snapshot", "incarnationId": incarnation, "storeEpoch": "epoch_audit", "storeRevision": 1, "legacyDefaults": {},
            "connections": [{"connectionId": OPENAI, "providerId": "openai", "credentialValue": MANAGED_KEY, "runConfig": {},
                "activation": {"activationId": "act_2", "connectionId": OPENAI, "configRevision": 1, "credentialRef": {"credentialId": "cred_2", "version": "v1"},
                    "storeEpoch": "epoch_audit", "policyId": "codevalanche-api-key", "policyRevision": 1, "enabledForNewRuns": true}}]});
        assert_eq!(authority.apply(&frame)["ok"], true);
        let chosen = ModelChoice { connection_id: OPENAI.into(), driver_id: "openai".into(), model_id: "gpt-5.5".into(), harness_id: "codex".into() };
        let launched = launch(route_of("codex", "openai"), &input(&world, &chosen, &authority)).expect("launched");
        let lease = launched.connection.as_ref().and_then(|run| run.lease()).expect("leased").clone();
        let scope = codevalanche_agent_runtime::provider_routes::managed::codex_api_key_scope(&lease, MANAGED_KEY);
        let expected = world.root.join("user-data").join("codex-api-key-homes").join(scope);
        assert_isolated(&world, &launched.env, &expected, MANAGED_KEY);
    }
}
