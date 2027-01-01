//! L5f end to end: a Codex run over `creator-local`, admitted through
//! `launch::engine_environment_with` against a fake managed engine (lock,
//! status, round RPC and health served by a scripted loopback transport), then
//! driven by the real Codex actor and the process helper over the fake Codex
//! app-server (`fn3_actor_probe codex`). The reservation is the engine hold
//! with exactly the forwards `Fn2Reservation` makes.
//!
//! Three scenarios, as L5c item 4 has for Claude Code: a normal run (the
//! generated home, the round's headers in `thread/start`, the answer, one
//! round held and released, no secret published); permanent refusals (the
//! engine's slot refusal ends the run with Node's code and words; the engine's
//! own typed verdict is not probed); and the engine's death (a retry, and a
//! terminal error whose probe is still in flight, both end the run with
//! Node's death sentence).
#[path = "support/actors.rs"]
mod support;
#[path = "support/codex_answer_journal.rs"]
mod answer_journal;
use codevalanche_agent_runtime::{
    actors::{self, codex::{CodexOperation, CodexRun, CodexStartup, ThreadAction}, ActorOutcome, ActorResources},
    ports::{BoundUsage, CodexRound, LaunchMaterial, LocalEngineContext, ModelChoice, ModelFacts, ModelReservation},
    provider_routes::{codex_managed, engine, launch},
    AgentResult,
};
use codevalanche_loopback_http::proof;
use codevalanche_ai_connections::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc, Mutex},
    time::Duration,
};

const TOKEN: &str = "synthetic-engine-token-0006";
const LEASE: &str = "synthetic-lease-token-0006";
const PORT: u16 = 11_793;
const IDENTITY_KEY: &str = "synthetic-identity-key-for-the-codex-engine-01";
const TAG: &str = "deepseek-r1:14b";
/// The pin of the platform the test is built for.
const PIN: &str = codevalanche_ai_connections::qualification::packs::windows_packs::CODEX_SHA256;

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

#[derive(Clone)]
struct Engine(Arc<Mutex<State>>);
struct State {
    alive: bool,
    /// The engine answers the spawn's status read, then is gone.
    dies_after_status: bool,
    /// How long a health read takes to fail once the engine is gone.
    slow_health: Duration,
    seen: Vec<(String, String, Value)>,
    /// L5h: the first status reads say the model is still loading.
    starting_reads: usize,
    /// L5h: what the engine's generation-progress surface answers (none: 404).
    progress: Option<Value>,
}
fn binding() -> Value {
    json!({"engineGeneration": 3, "modelGeneration": 7, "planVersion": "a".repeat(64), "contextWindowTokens": 8192})
}
fn answer(status: u16, body: Value) -> Result<HttpResponse, TransportError> {
    Ok(HttpResponse { status, headers: Default::default(), body: serde_json::to_vec(&body).unwrap() })
}
impl Engine {
    fn paths(&self) -> Vec<String> {
        std::mem::take(&mut self.0.lock().unwrap().seen).into_iter().map(|(method, path, _)| format!("{method} {path}")).collect()
    }
}
impl HttpTransport for Engine {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let mut state = self.0.lock().unwrap();
        let path = request.url.strip_prefix(&format!("http://127.0.0.1:{PORT}")).expect("only the managed engine is asked").to_owned();
        let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
        // A live engine answers an identity challenge with its proof; the run's
        // own requests are what the tests count, so the challenge is not one of them.
        if let (true, Some(challenge)) = (state.alive, request.headers.get(proof::CHALLENGE_HEADER)) {
            let headers = [(proof::PROOF_HEADER.to_owned(), proof::proof(IDENTITY_KEY, challenge))].into_iter().collect();
            return Ok(HttpResponse { status: 401, headers, body: br#"{"error":"engine_unauthorized"}"#.to_vec() });
        }
        state.seen.push((request.method.clone(), path.clone(), body.clone()));
        if !state.alive {
            let delay = if path == "/api/health" { state.slow_health } else { Duration::ZERO };
            drop(state);
            std::thread::sleep(delay);
            return Err(TransportError::Upstream);
        }
        // L5h: the progress poll rides the run's own bearer, not the control header.
        if path.starts_with("/generation-progress?") {
            return match (request.headers.get("Authorization").map(String::as_str), state.progress.clone()) {
                (Some(bearer), Some(body)) if bearer == format!("Bearer {TOKEN}") => answer(200, body),
                (Some(bearer), _) if bearer == format!("Bearer {TOKEN}") => answer(404, json!({})),
                _ => answer(401, json!({"error": "engine_unauthorized"})),
            };
        }
        if request.headers.get(engine::TOKEN_HEADER).map(String::as_str) != Some(TOKEN) {
            return answer(401, json!({"error": "engine_unauthorized"}));
        }
        match path.as_str() {
            "/api/health" => answer(200, json!({"ok": true, "engineName": "node-llama-cpp", "pid": 4242, "generation": 3, "processStartedAtMs": 1_700_000_000_000u64,
                "executable": "/synthetic/engine-control", "executableIdentity": "100:200"})),
            "/api/runtime/status" if state.starting_reads > 0 => {
                state.starting_reads -= 1;
                answer(200, json!({"runtime": {"status": "starting", "tag": TAG, "modelReady": false, "generation": 3, "modelGeneration": 7,
                "planVersion": "a".repeat(64), "contextWindowTokens": 8192, "planInputsCurrent": true}}))
            }
            "/api/runtime/status" => {
                state.alive = !state.dies_after_status;
                answer(200, json!({"runtime": {"status": "ready", "tag": TAG, "modelReady": true, "generation": 3, "modelGeneration": 7,
                "planVersion": "a".repeat(64), "contextWindowTokens": 8192, "planInputsCurrent": true}}))
            }
            "/api/runtime/round/acquire" => answer(200, json!({"ok": true, "acquisitionId": body["acquisitionId"], "leaseToken": LEASE, "instanceBinding": binding(),
                "modelId": TAG, "artifactSha256": "c".repeat(64)})),
            "/api/runtime/round/release" => answer(200, json!({"ok": true, "acquisitionId": body["acquisitionId"], "released": true})),
            other => panic!("unexpected engine path {other}"),
        }
    }
}

struct World {
    temp: tempfile::TempDir,
    profile: PathBuf,
    raw: BTreeMap<String, String>,
    engine: Engine,
    ctx: Context,
}
fn world() -> World {
    proof::register_key(PORT, IDENTITY_KEY);
    let temp = support::temporary();
    let profile = temp.path().join("profile");
    let engine_root = profile.join("codevalanche-engine");
    std::fs::create_dir_all(&engine_root).unwrap();
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let lock = json!({"pid": 4242, "port": PORT, "token": TOKEN, "startedAt": "2026-11-03T00:00:00.000Z", "engineName": "node-llama-cpp",
        "script": "engine-control", "generation": 3, "processStartedAtMs": 1_700_000_000_000u64, "executable": "/synthetic/engine-control",
        "executableIdentity": "100:200"});
    std::fs::write(engine_root.join("engine.lock"), serde_json::to_vec(&lock).unwrap()).unwrap();
    let mut raw: BTreeMap<String, String> = support::environment();
    raw.extend([
        ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
        ("HOME".to_owned(), home.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
        ("CODEVALANCHE_MANAGED_ENGINE_PORT".to_owned(), PORT.to_string()),
        ("CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE".to_owned(), "/synthetic/llama-server".to_owned()),
        ("MY_OWN_VARIABLE".to_owned(), "mine".to_owned()),
    ]);
    let engine = Engine(Arc::new(Mutex::new(State { alive: true, dies_after_status: false, slow_health: Duration::ZERO, seen: Vec::new(), starting_reads: 0, progress: None })));
    let ctx = Context::new(profile.clone(), raw.clone(), 1_800_000_000_000, Arc::new(engine.clone()), Arc::new(NoCustody)).unwrap();
    World { temp, profile, raw, engine, ctx }
}
fn choice() -> ModelChoice {
    ModelChoice { connection_id: "local".into(), driver_id: engine::DRIVER_ID.into(), model_id: TAG.into(), harness_id: "codex".into() }
}
fn admit(world: &World) -> (BTreeMap<String, String>, engine::EngineHold) {
    assert!(matches!(launch::route_of("codex", engine::DRIVER_ID), Some(launch::Route::Engine)));
    let trusted = codex_managed::TrustedRuntime { version: codevalanche_ai_connections::qualification::packs::windows_packs::CODEX_VERSION.into(), sha256: PIN.into() };
    let (env, hold) = launch::engine_environment_with(
        &launch::LaunchInput {
            ctx: &world.ctx,
            raw_env: &world.raw,
            choice: &choice(),
            workspace_id: "ws",
            conversation_id: "conversation",
            run_id: "run-codex-1",
            request: &serde_json::Value::Null,
            projects: None,
            starter: Arc::new(engine::AdoptOnly),
            cancelled: &|| false,
            connections: codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared(),
            notice: None,
            cache_authority: None,
        },
        Some(&trusted),
    )
    .expect("admitted");
    (env, hold)
}

/// The engine hold behind exactly the forwards `Fn2Reservation` makes.
struct EngineModel {
    facts: ModelFacts,
    cwd: PathBuf,
    env: BTreeMap<String, String>,
    hold: engine::EngineHold,
    traces: Mutex<Vec<(String, Value)>>,
}
impl ModelReservation for EngineModel {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.hold.assert_alive()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.assert_current()?;
        self.hold.assert_instance().map_err(|code| codevalanche_agent_runtime::AgentError::new(409, code, code))?;
        Ok(LaunchMaterial { executable: support::fixture(), args: args.to_vec(), cwd: self.cwd.clone(), environment: self.env.clone() })
    }
    fn observe_transport_frame(&self, frame: &Value) {
        self.hold.observe(frame)
    }
    fn failure_message(&self, code: &str) -> Option<String> {
        self.hold.verdict().filter(|(ended, _)| ended == code).map(|(_, message)| message)
    }
    fn codex_round(&self) -> Option<CodexRound> {
        self.hold.codex_round()
    }
    fn settle_transport_verdict(&self) {
        self.hold.settle()
    }
    fn local_engine_context(&self) -> Option<LocalEngineContext> {
        self.hold.context.clone()
    }
    fn classify_transport_failure(&self, message: &str, active_context_tokens: Option<u64>) {
        self.hold.classify_failure(message, active_context_tokens)
    }
    fn transport_envelope(&self, error: &Value) -> Option<(String, bool)> {
        self.hold.transport_envelope(error)
    }
    fn generation_poll(&self) -> Option<Arc<dyn Fn() -> Option<Value> + Send + Sync>> {
        self.hold.generation_poll()
    }
    fn assert_instance_current(&self) -> AgentResult<()> {
        self.hold.assert_instance().map_err(|code| codevalanche_agent_runtime::AgentError::new(409, code, code))
    }
    fn trace(&self, step: &str, details: Value) {
        self.traces.lock().unwrap().push((step.to_owned(), details));
    }
}

struct Outcome {
    result: Option<actors::ActorResult>,
    failure: Option<String>,
    failure_message: Option<String>,
    committed: Vec<Value>,
    stdin: String,
    model: Arc<EngineModel>,
}
/// Drives one Codex turn: the plan's thread parameters carry the round's
/// native thread config as `config` (`native_plans`' rule), and the actor
/// runs the fake app-server with the admitted environment.
fn run(world: &World, env: BTreeMap<String, String>, hold: engine::EngineHold, script: Option<&[Value]>) -> Outcome {
    run_with(world, env, hold, script, None, None)
}
/// [`run`], with a second turn's script (a continuation) and the prompt
/// estimate the prefill wait names.
fn run_with(world: &World, env: BTreeMap<String, String>, hold: engine::EngineHold, script: Option<&[Value]>, next: Option<&[Value]>, prompt_tokens: Option<u64>) -> Outcome {
    let round = hold.codex_round().expect("the run holds a round");
    let mut env = env;
    let log = world.temp.path().join(format!("stdin-{}.jsonl", rand_suffix()));
    env.insert("FN3_FIXTURE_LOG".into(), log.to_string_lossy().into_owned());
    match script {
        Some(lines) => {
            let path = world.temp.path().join(format!("turn-{}.jsonl", rand_suffix()));
            std::fs::write(&path, lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
            env.insert("FN3_FIXTURE_TURN_SCRIPT".into(), path.to_string_lossy().into_owned());
        }
        None => {
            env.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
        }
    }
    if let Some(lines) = next {
        let path = world.temp.path().join(format!("turn-next-{}.jsonl", rand_suffix()));
        std::fs::write(&path, lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
        env.insert("FN3_FIXTURE_TURN_SCRIPT_NEXT".into(), path.to_string_lossy().into_owned());
    }
    let workspace = world.temp.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let model = Arc::new(EngineModel {
        facts: ModelFacts {
            choice: choice(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: json!({}),
            connection: json!({}),
            credential_generation: "local".into(),
        },
        cwd: workspace.clone(),
        env,
        hold,
        traces: Mutex::new(Vec::new()),
    });
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let resources = ActorResources {
        accepted_material: None,
        model: model.clone(),
        authority: Arc::new(support::Authority(Arc::new(AtomicBool::new(true)))),
        runner,
        sink: sink.clone(),
    };
    let actor = actors::codex::spawn(
        resources,
        CodexRun {
            helper: support::helper(),
            args: vec!["codex".into()],
            initialize: json!({"clientInfo": {"name": "fixture", "version": "1"}}),
            thread: ThreadAction::Start(json!({"cwd": workspace, "model": TAG, "config": round.thread_config, "ephemeral": false})),
            turn: json!({"input": [{"type": "text", "text": "fix the bug"}]}),
            startup: CodexStartup { api_key: None, discover_permissions: false, read_personal_config: false, fork_fallback_tools: vec![], local_prompt_tokens: prompt_tokens, fresh_on_missing: None, follow_default_model: false, reactions: None },
            operation: CodexOperation::Turn,
            known_secrets: vec![TOKEN.into(), LEASE.into()],
            base_time_ms: 0,
            image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)),
            plugin: None,
        },
        4,
    );
    let completion = match actor.completion.recv_timeout(Duration::from_secs(20)) {
        Ok(done) => done,
        Err(error) => {
            actor.handle.retire();
            let _ = actor.completion.recv_timeout(Duration::from_secs(5));
            panic!("fixture did not settle: {error}")
        }
    };
    let failure_message = completion.failure.as_deref().and_then(|code| model.failure_message(code));
    let result = sink.1.lock().unwrap().pop();
    let committed = sink.0.lock().unwrap().clone();
    // The turn is over: the runtime gives its engine round (and its place on
    // the engine) back here, as `LocalEngineRound` does (check of 1.1.58).
    model.hold.release_round();
    Outcome { result, failure: completion.failure, failure_message, committed, stdin: std::fs::read_to_string(&log).unwrap_or_default(), model }
}
fn rand_suffix() -> String {
    engine::new_acquisition_id()
}
fn assert_no_secret_published(outcome: &Outcome) {
    let published = serde_json::to_string(&outcome.committed).unwrap() + outcome.result.as_ref().map_or("", |r| r.answer.as_str()) + outcome.failure_message.as_deref().unwrap_or("");
    assert!(!published.contains(TOKEN) && !published.contains(LEASE), "a secret was published");
}

#[test]
fn a_codex_run_over_the_managed_engine_runs_with_the_rounds_headers_and_releases_the_round() {
    let world = world();
    let (env, hold) = admit(&world);
    // The generated home: the engine's grant under its own key, CODEX_HOME in
    // the profile's codex-local-homes, the person's own variables kept.
    let home = PathBuf::from(&env["CODEX_HOME"]);
    assert!(home.starts_with(world.profile.join("codex-local-homes")), "{home:?}");
    assert_eq!(env["CODEVALANCHE_LOCAL_ENGINE_API_KEY"], TOKEN);
    assert_eq!(env["MY_OWN_VARIABLE"], "mine");
    assert!(!env.contains_key("CODEVALANCHE_LOCAL_INSTANCE_BINDING") && !env.contains_key("CODEVALANCHE_LOCAL_RUN_ID"), "a round's headers are static");
    assert!(!env.values().any(|v| v.contains(LEASE)), "the lease token is never the child's environment");
    let config = std::fs::read_to_string(home.join("config.toml")).unwrap();
    assert!(config.contains(&format!("base_url = \"http://127.0.0.1:{PORT}/v1\"")), "{config}");
    assert!(config.contains("env_key = \"CODEVALANCHE_LOCAL_ENGINE_API_KEY\""));
    assert!(config.contains(&format!("\"X-Codevalanche-Run-Id\" = \"{}\"", engine::opaque_id("run-codex-1"))));
    assert!(config.contains("\"X-Codevalanche-Round-Contract\" = \"v1\""));
    assert!(config.contains(&format!("\"X-Codevalanche-Codex-Version\" = \"{}\", \"X-Codevalanche-Codex-Sha256\" = \"{PIN}\"", codevalanche_ai_connections::qualification::packs::windows_packs::CODEX_VERSION)), "the terminal contract names the trusted binary");
    assert!(config.contains("stream_max_retries = 0") && config.contains("model_context_window = 8192"));
    assert!(!config.contains(TOKEN) && !config.contains(LEASE), "no secret on disk");
    let catalogs: Vec<String> = std::fs::read_dir(&home).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("local-model-catalog-")).collect();
    assert_eq!(catalogs.len(), 1);
    assert!(config.contains(&catalogs[0]));
    assert!(hold.revalidate_before_spawn, "Codex revalidates the instance before the spawn");
    let paths = world.engine.paths();
    assert_eq!(paths, ["GET /api/runtime/status", "POST /api/runtime/round/acquire"]);
    let acquisition = {
        let round = hold.codex_round().unwrap();
        let headers = &round.thread_config["model_providers.codevalanche_local_engine.http_headers"];
        assert_eq!(round.thread_config["model_provider"], "codevalanche_local_engine");
        assert_eq!(headers["X-Codevalanche-Round-Lease-Token"], LEASE);
        assert_eq!(headers["X-Codevalanche-Instance-Binding"], binding().to_string());
        assert_eq!(round.secrets, vec![LEASE.to_owned()]);
        headers["X-Codevalanche-Round-Acquisition-Id"].as_str().unwrap().to_owned()
    };

    let outcome = run(&world, env, hold, None);
    assert_eq!(outcome.failure, None);
    assert!(matches!(outcome.result.as_ref().expect("the actor reports its result").outcome, ActorOutcome::Completed));
    assert!(outcome.committed.iter().any(|e| e.to_string().contains("fixture answer")), "the answer reached the sink");
    // `thread/start` carried the round's headers as native thread config.
    let start = outcome.stdin.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).find(|f| f["method"] == "thread/start").expect("thread/start");
    assert_eq!(start["params"]["model"], TAG);
    assert!(start["params"].get("modelProvider").is_none());
    assert_eq!(start["params"]["config"]["model_provider"], "codevalanche_local_engine");
    assert_eq!(start["params"]["config"]["model_providers.codevalanche_local_engine.http_headers"]["X-Codevalanche-Round-Acquisition-Id"], acquisition);
    assert_no_secret_published(&outcome);
    // The instance was revalidated before the spawn; the round is released
    // exactly once, when the turn ends (check of 1.1.58: before, only when the
    // reservation ended, which a kept process could postpone forever).
    // (and the engine's own progress poll, which has no say in the run).
    let paths: Vec<String> = world.engine.paths().into_iter().filter(|p| !p.starts_with("GET /generation-progress")).collect();
    assert_eq!(paths, ["GET /api/runtime/status", "POST /api/runtime/round/release"]);
    drop(outcome);
    assert!(world.engine.paths().is_empty(), "released once");
}

fn error(will_retry: bool, message: &str, code: Option<&str>) -> Value {
    json!({"method": "error", "params": {"threadId": "fixture-thread", "turnId": "fixture-turn", "willRetry": will_retry, "error": {"message": message, "code": code}}})
}
fn failed_turn() -> Value {
    json!({"method": "turn/completed", "params": {"threadId": "fixture-thread", "turn": {"id": "fixture-turn", "status": "failed", "error": {"message": "turn failed"}}}})
}

#[test]
fn the_engines_slot_refusal_ends_the_run_and_its_typed_verdict_is_not_probed() {
    let world = world();
    let (env, hold) = admit(&world);
    world.engine.paths();
    let outcome = run(&world, env, hold, Some(&[error(true, "unexpected status 429: slot_queue_full", None), failed_turn()]));
    assert_eq!(outcome.failure.as_deref(), Some("slot_queue_full"));
    assert_eq!(outcome.failure_message.as_deref(), Some("The local model is already serving another request. Wait for it to finish, then retry. (slot_queue_full)"));
    assert_no_secret_published(&outcome);
    let paths = world.engine.paths();
    assert!(!paths.iter().any(|p| p == "GET /api/health"), "the engine's own verdict proves it is alive: {paths:?}");

    // A terminal frame that is the engine's typed verdict ends the turn as
    // Codex reports it, and nothing asks the engine whether it is there.
    let (env, hold) = admit(&world);
    world.engine.paths();
    let outcome = run(&world, env, hold, Some(&[error(false, "refused", Some("codevalanche_local_model_guardrail_refused")), failed_turn()]));
    assert_eq!(outcome.failure.as_deref(), Some("codex_native_turn_failed"));
    assert_eq!(outcome.failure_message, None);
    assert!(!world.engine.paths().iter().any(|p| p == "GET /api/health"));
    assert_eq!(outcome.model.hold.verdict(), None);
}

/// The reason a failed turn files beside its code (`failure_detail`), if any.
fn filed_reason(outcome: &Outcome) -> Option<String> {
    outcome.committed.iter().rev().find(|e| e["kind"] == "failure_detail").map(|e| {
        assert_eq!(e["code"], outcome.failure.as_deref().unwrap_or(""), "the reason is filed for the failure it explains");
        e["message"].as_str().unwrap_or("").to_owned()
    })
}

#[test]
fn f105_a_turn_the_provider_refused_files_the_providers_own_words() {
    // Pas 2, lot 3 (20 Nov 2026): the provider refused the request with its
    // reason, and the person read only "The run ended without producing an
    // answer". The reason Codex passed on is filed with the failure.
    let world = world();
    let (env, hold) = admit(&world);
    let refused = "unexpected status 400 Bad Request: Expected a streaming F6 bench prompt for the synthetic model, url: http://127.0.0.1:9/v1/responses, request id: req_fixture";
    let outcome = run(&world, env, hold, Some(&[error(false, refused, None), failed_turn()]));
    assert_eq!(outcome.failure.as_deref(), Some("codex_native_turn_failed"));
    assert_eq!(filed_reason(&outcome).as_deref(), Some("Expected a streaming F6 bench prompt for the synthetic model (HTTP 400)."));
    assert_no_secret_published(&outcome);

    // A JSON body: its own message, not the braces.
    let (env, hold) = admit(&world);
    let body = r#"unexpected status 400 Bad Request: {"error":{"type":"invalid_request_error","message":"model must be the fixture model id"}}"#;
    let outcome = run(&world, env, hold, Some(&[error(false, body, None), failed_turn()]));
    assert_eq!(filed_reason(&outcome).as_deref(), Some("Model must be the fixture model id (HTTP 400)."));

    // A reason that carries a secret the run knows is never filed with it.
    let (env, hold) = admit(&world);
    let leaked = format!("unexpected status 401 Unauthorized: Invalid token {LEASE} for this server");
    let outcome = run(&world, env, hold, Some(&[error(false, &leaked, None), failed_turn()]));
    assert!(filed_reason(&outcome).is_some_and(|reason| !reason.contains(LEASE) && reason.ends_with("(HTTP 401).")), "{:?}", filed_reason(&outcome));
    assert_no_secret_published(&outcome);

    // No words, only a status, or a retry still in progress: nothing is filed,
    // and the run says its usual sentence.
    // (Codex's failed turn repeats the error's words, as it does natively.)
    let turn = |message: &str| json!({"method": "turn/completed", "params": {"threadId": "fixture-thread", "turn": {"id": "fixture-turn", "status": "failed", "error": {"message": message}}}});
    for script in [
        vec![error(false, "unexpected status 503 Service Unavailable", None), turn("unexpected status 503 Service Unavailable")],
        vec![error(true, "Reconnecting... 1/5", None), turn("turn_failed")],
    ] {
        let (env, hold) = admit(&world);
        let outcome = run(&world, env, hold, Some(&script));
        assert_eq!(outcome.failure.as_deref(), Some("codex_native_turn_failed"));
        assert_eq!(filed_reason(&outcome), None);
    }
}

#[test]
fn the_engine_dying_mid_run_ends_it_with_nodes_death_sentence() {
    // A retry the CLI would wait out: the engine is asked, found gone, and
    // the run ends at once.
    let world = world();
    let (env, hold) = admit(&world);
    world.engine.paths();
    world.engine.0.lock().unwrap().dies_after_status = true;
    let reason = "error sending request for url (http://127.0.0.1:11793/v1/responses)";
    let retry = json!({"method": "error", "params": {"threadId": "fixture-thread", "turnId": "fixture-turn", "willRetry": true,
        "error": {"message": "Reconnecting... 1/5", "additionalDetails": reason}}});
    let outcome = run(&world, env, hold, Some(&[retry]));
    assert_eq!(outcome.failure.as_deref(), Some("local_engine_unavailable"));
    assert_eq!(outcome.failure_message.as_deref(), Some(engine::death_message("Codex", None, reason).as_str()));
    assert_no_secret_published(&outcome);
    assert!(world.engine.paths().iter().any(|p| p == "GET /api/health"));

    // D9: a terminal error that is not the engine's typed verdict asks too,
    // and the failed turn waits for that answer: the crash, not the teardown.
    let world = self::world();
    let (env, hold) = admit(&world);
    {
        let mut state = world.engine.0.lock().unwrap();
        state.dies_after_status = true;
        // The probe is still out when the turn fails: the run waits for it.
        state.slow_health = Duration::from_millis(800);
    }
    let outcome = run(&world, env, hold, Some(&[error(false, "stream disconnected before completion", None), failed_turn()]));
    assert_eq!(outcome.failure.as_deref(), Some("local_engine_unavailable"));
    assert_eq!(outcome.failure_message.as_deref(), Some(engine::death_message("Codex", None, "stream disconnected before completion").as_str()));
}

// ---------------------------------------------------------------------------
// L5h: what a managed local Codex run says and decides beside its turn.
// ---------------------------------------------------------------------------

fn typed_error(will_retry: bool, info: &str, message: &str) -> Value {
    json!({"method": "error", "params": {"threadId": "fixture-thread", "turnId": "fixture-turn", "willRetry": will_retry, "error": {"message": message, "codexErrorInfo": info}}})
}
fn usage_reading(turn: &str, total: u64, speed: Option<Value>) -> Value {
    let mut usage = json!({"last": {"totalTokens": total, "inputTokens": total, "outputTokens": 0}, "total": {"totalTokens": total}});
    if let Some(speed) = speed {
        usage["codevalanche"] = speed;
    }
    json!({"method": "thread/tokenUsage/updated", "params": {"threadId": "fixture-thread", "turnId": turn, "tokenUsage": usage}})
}
fn turn_started(turn: &str) -> Value {
    json!({"method": "turn/started", "params": {"threadId": "fixture-thread", "turn": {"id": turn}}})
}
fn plan(turn: &str, steps: &[(&str, &str)]) -> Value {
    json!({"method": "turn/plan/updated", "params": {"threadId": "fixture-thread", "turnId": turn, "plan": steps.iter().map(|(step, status)| json!({"step": step, "status": status})).collect::<Vec<_>>()}})
}
fn message(turn: &str, phase: Value, text: &str) -> Value {
    json!({"method": "item/completed", "params": {"threadId": "fixture-thread", "turnId": turn, "item": {"id": format!("m-{turn}"), "type": "agentMessage", "phase": phase, "text": text}}})
}
fn completed(turn: &str) -> Value {
    json!({"method": "turn/completed", "params": {"threadId": "fixture-thread", "turn": {"id": turn, "status": "completed"}}})
}
/// The run's own stdout lines that are harness envelopes.
fn envelopes(outcome: &Outcome) -> Vec<Value> {
    outcome
        .committed
        .iter()
        .filter(|e| e["kind"] == "stdout")
        .flat_map(|e| e["text"].as_str().unwrap_or("").lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect::<Vec<_>>())
        .filter(|v| v["format"].as_str().is_some_and(|f| f.starts_with("codevalanche.harness_")))
        .collect()
}
fn failed(info: Option<&str>) -> Value {
    json!({"method": "turn/completed", "params": {"threadId": "fixture-thread", "turn": {"id": "fixture-turn", "status": "failed", "error": {"message": "turn failed", "codexErrorInfo": info}}}})
}

#[test]
fn a_failure_that_is_the_window_is_named_as_the_window_and_an_engine_fault_is_not() {
    // A 502 after the run had filled the loaded window (7,000 of 8,192).
    let world = world();
    let (env, hold) = admit(&world);
    let script = [usage_reading("fixture-turn", 7_000, None), error(false, "unexpected status 502 Bad Gateway", None), failed_turn()];
    let outcome = run(&world, env, hold, Some(&script));
    assert_eq!(outcome.failure.as_deref(), Some("local_engine_context_window_filled"));
    let message = outcome.failure_message.clone().expect("the sentence");
    assert!(message.starts_with("The local engine stopped answering (502 Bad Gateway) after this run filled about 7,000 of the 8,192-token context window"), "{message}");
    assert_no_secret_published(&outcome);

    // The same 502 with the window far from full is the engine itself.
    let (env, hold) = admit(&world);
    let script = [usage_reading("fixture-turn", 4_000, None), error(false, "unexpected status 502 Bad Gateway", None), failed_turn()];
    let outcome = run(&world, env, hold, Some(&script));
    assert_eq!(outcome.failure.as_deref(), Some("local_engine_upstream_failed"));
    assert!(outcome.failure_message.unwrap().contains("the window was not full, so the cause is the engine itself"));

    // A 502 with no context reading is never relabelled as a full window.
    let (env, hold) = admit(&world);
    let outcome = run(&world, env, hold, Some(&[error(false, "unexpected status 502 Bad Gateway", None), failed_turn()]));
    assert_eq!(outcome.failure.as_deref(), Some("codex_native_turn_failed"));
    assert_eq!(outcome.failure_message, None);

    // Codex's typed verdict: its code reads as its sentence.
    let (env, hold) = admit(&world);
    let outcome = run(&world, env, hold, Some(&[typed_error(false, "contextWindowExceeded", "The prompt does not fit"), failed_turn()]));
    assert_eq!(outcome.failure.as_deref(), Some("context_window_exceeded"));
    assert_eq!(outcome.failure_message.as_deref(), Some("context_window_exceeded"));

    // A failed turn that carries the type with no `error` before it ends the
    // run the same way, and the harness's transport line is said once.
    let (env, hold) = admit(&world);
    // (the app-server always opens a turn before it ends one)
    let outcome = run(&world, env, hold, Some(&[turn_started("fixture-turn"), failed(Some("contextWindowExceeded"))]));
    assert_eq!(outcome.failure.as_deref(), Some("context_window_exceeded"));
    let lines = envelopes(&outcome);
    let transport: Vec<_> = lines.iter().filter(|v| v["format"] == "codevalanche.harness_transport_error.v1").collect();
    assert_eq!(transport.len(), 1, "{lines:?}");
    assert_eq!(transport[0]["retryable"], false);
    assert_eq!(transport[0]["code"], "context_window_exceeded");

    // An answer the engine cut or stopped itself: the code is the sentence.
    for code in ["codevalanche_local_answer_incomplete", "codevalanche_local_response_repetition", "codevalanche_local_response_stalled"] {
        let (env, hold) = admit(&world);
        let outcome = run(&world, env, hold, Some(&[error(false, &format!("{{\"code\":\"{code}\"}}"), None), failed_turn()]));
        assert_eq!(outcome.failure.as_deref(), Some(code));
        assert_eq!(outcome.failure_message.as_deref(), Some(code));
    }
}

#[test]
fn the_engines_measured_speed_the_transport_line_and_the_progress_poll_reach_the_run() {
    let world = world();
    world.engine.0.lock().unwrap().progress = Some(json!({"codevalanche": {"promptTokens": 99, "promptMs": 98, "predictedTokens": 97, "predictedMs": 96}}));
    let (env, hold) = admit(&world);
    let measured = json!({"promptTokens": 11, "promptMs": 22, "predictedTokens": 33, "predictedMs": 44});
    let script = [
        turn_started("fixture-turn"),
        error(true, "Reconnecting... 1/5", None),
        usage_reading("fixture-turn", 500, Some(measured.clone())),
        usage_reading("fixture-turn", 600, Some(json!({"promptTokens": 1}))),
        message("fixture-turn", json!("final_answer"), "done"),
        completed("fixture-turn"),
    ];
    let outcome = run(&world, env, hold, Some(&script));
    assert_eq!(outcome.failure, None);
    let lines = envelopes(&outcome);
    let speeds: Vec<&Value> = lines.iter().filter(|v| v["format"] == "codevalanche.harness_generation_speed.v1").collect();
    assert!(speeds.iter().any(|v| v["promptTokens"] == 11 && v["predictedMs"] == 44 && v["source"] == "codex_cli"), "the usage line: {speeds:?}");
    assert!(speeds.iter().any(|v| v["promptTokens"] == 99 && v["predictedMs"] == 96), "the engine's own progress: {speeds:?}");
    assert_eq!(speeds.iter().filter(|v| v["promptTokens"] == 99).count(), 1, "an unchanged measurement is said once");
    assert!(!speeds.iter().any(|v| v["promptTokens"] == 1), "half a measurement is no measurement");
    let retry: Vec<_> = lines.iter().filter(|v| v["format"] == "codevalanche.harness_transport_error.v1").collect();
    assert_eq!(retry.len(), 1);
    assert_eq!(retry[0]["retryable"], true);
    assert!(retry[0]["attempt"].is_null(), "a local route names no attempt (Node reads none there)");
    assert_no_secret_published(&outcome);
}

#[test]
fn the_prefill_wait_is_said_every_five_seconds_until_the_model_answers() {
    let world = world();
    let (env, hold) = admit(&world);
    let script = [turn_started("fixture-turn"), json!({"sleep_ms": 5_400}), message("fixture-turn", json!("final_answer"), "done"), completed("fixture-turn")];
    let outcome = run_with(&world, env, hold, Some(&script), None, Some(1_234));
    assert_eq!(outcome.failure, None);
    let waits: Vec<Value> = envelopes(&outcome).into_iter().filter(|v| v["format"] == "codevalanche.harness_waiting.v1").collect();
    assert_eq!(waits.len(), 1, "{waits:?}");
    assert_eq!(waits[0]["phase"], "prefill");
    assert_eq!(waits[0]["promptTokens"], 1_234);
    let elapsed = waits[0]["elapsedMs"].as_u64().unwrap();
    assert!((5_000..5_400).contains(&elapsed), "{elapsed}");
}

const UNFINISHED: &[(&str, &str)] = &[("Read the file", "completed"), ("Fix it", "pending")];

#[test]
fn a_turn_that_ends_with_its_plan_unfinished_is_continued_in_the_same_session() {
    let world = world();
    let (env, hold) = admit(&world);
    let first = [turn_started("fixture-turn"), plan("fixture-turn", UNFINISHED), message("fixture-turn", json!("commentary"), "Reading the file"), completed("fixture-turn")];
    let next = [
        turn_started("fixture-turn-2"),
        plan("fixture-turn-2", &[("Read the file", "completed"), ("Fix it", "completed")]),
        message("fixture-turn-2", json!("final_answer"), "Fixed"),
        json!({"method": "turn/completed", "params": {"threadId": "fixture-thread", "turn": {"id": "fixture-turn-2", "status": "completed"}}}),
    ];
    let outcome = run_with(&world, env, hold, Some(&first), Some(&next), None);
    assert_eq!(outcome.failure, None, "{:?}", outcome.failure_message);
    assert!(matches!(outcome.result.as_ref().expect("the actor reports its result").outcome, ActorOutcome::Completed));
    let starts: Vec<Value> = outcome.stdin.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|f| f["method"] == "turn/start").collect();
    assert_eq!(starts.len(), 2, "the continuation is a second turn/start");
    assert_eq!(starts[0]["params"]["input"][0]["text"], "fix the bug");
    assert_eq!(starts[1]["params"]["input"][0]["text"], actors::codex_continuation::CONTINUATION_INPUT);
    assert_eq!(starts[1]["params"]["threadId"], "fixture-thread");
    assert_eq!(starts[1]["params"]["input"][0]["text_elements"], json!([]));
    assert_eq!(outcome.model.traces.lock().unwrap().as_slice(), [("local_continuation.started".to_owned(), json!({"evidence": "unfinished_native_plan"}))]);
    assert_no_secret_published(&outcome);
}

#[test]
fn a_continuation_that_makes_no_progress_ends_the_run_as_stalled() {
    let world = world();
    let (env, hold) = admit(&world);
    let first = [turn_started("fixture-turn"), plan("fixture-turn", UNFINISHED), message("fixture-turn", json!("commentary"), "Reading the file"), completed("fixture-turn")];
    let next = [turn_started("fixture-turn-2"), plan("fixture-turn-2", UNFINISHED), message("fixture-turn-2", json!("commentary"), "Still reading"), completed("fixture-turn-2")];
    let outcome = run_with(&world, env, hold, Some(&first), Some(&next), None);
    assert_eq!(outcome.failure.as_deref(), Some("codex_cli_local_plan_stalled"));
    let starts = outcome.stdin.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|f| f["method"] == "turn/start").count();
    assert_eq!(starts, 2, "asked once, never twice");
}

#[test]
fn a_transport_error_or_a_finished_plan_is_never_continued() {
    let world = world();
    // The CLI reported a transport error during the run.
    let (env, hold) = admit(&world);
    let script = [turn_started("fixture-turn"), error(true, "Reconnecting... 1/5", None), plan("fixture-turn", UNFINISHED), message("fixture-turn", json!("commentary"), "Reading"), completed("fixture-turn")];
    let outcome = run(&world, env, hold, Some(&script));
    assert_eq!(outcome.failure, None);
    assert_eq!(outcome.stdin.lines().filter(|l| l.contains("\"turn/start\"")).count(), 1);
    // A plan with nothing left.
    let (env, hold) = admit(&world);
    let script = [turn_started("fixture-turn"), plan("fixture-turn", &[("Read the file", "completed")]), message("fixture-turn", json!("commentary"), "Done"), completed("fixture-turn")];
    let outcome = run(&world, env, hold, Some(&script));
    assert_eq!(outcome.failure, None);
    assert_eq!(outcome.stdin.lines().filter(|l| l.contains("\"turn/start\"")).count(), 1);
}

#[test]
fn the_loading_notice_speaks_once_while_the_model_loads() {
    let world = world();
    world.engine.0.lock().unwrap().starting_reads = 2;
    let lines = Mutex::new(Vec::<String>::new());
    let notice = |line: &str| lines.lock().unwrap().push(line.to_owned());
    let trusted = codex_managed::TrustedRuntime { version: codevalanche_ai_connections::qualification::packs::windows_packs::CODEX_VERSION.into(), sha256: PIN.into() };
    let (_env, hold) = launch::engine_environment_with(
        &launch::LaunchInput {
            ctx: &world.ctx,
            raw_env: &world.raw,
            choice: &choice(),
            workspace_id: "ws",
            conversation_id: "conversation",
            run_id: "run-codex-loading",
            request: &serde_json::Value::Null,
            projects: None,
            starter: Arc::new(engine::AdoptOnly),
            cancelled: &|| false,
            connections: codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared(),
            notice: Some(&notice),
            cache_authority: None,
        },
        Some(&trusted),
    )
    .expect("admitted once the model is ready");
    // Tests in this file share the app's one line of local turns: a turn
    // line may come first while another test holds the engine (check of 1.1.58).
    let spoken: Vec<String> = lines.lock().unwrap().iter().filter(|line| !line.contains("\"phase\":\"turn\"")).cloned().collect();
    assert_eq!(spoken.len(), 1, "{spoken:?}");
    assert!(spoken[0].ends_with('\n'));
    let envelope: Value = serde_json::from_str(spoken[0].trim_end()).unwrap();
    assert_eq!(envelope["format"], "codevalanche.harness_waiting.v1");
    assert_eq!(envelope["phase"], "loading");
    assert_eq!(envelope["source"], "codex_cli");
    assert_eq!(envelope["modelLabel"], "DeepSeek R1 Distill Qwen 14B");
    assert!(envelope["elapsedMs"].as_u64().is_some());
    drop(hold);
}

mod completed_message {
    use super::*;
    const TURN: &str = "fixture-turn";
    const FIRST: &str = "Verification complete.";
    const FULL: &str = "Verification complete. Tests did NOT pass.";

    fn delta(text: &str) -> Value {
        json!({"method":"item/agentMessage/delta","params":{
            "threadId":"fixture-thread","turnId":TURN,"itemId":"m-fixture-turn","delta":text}})
    }

    fn result(messages: Vec<Value>) -> String {
        let w = world();
        let (env, hold) = admit(&w);
        let mut frames = vec![turn_started(TURN)];
        frames.extend(messages);
        frames.push(completed(TURN));
        let out = run(&w, env, hold, Some(&frames));
        assert_eq!(out.failure, None);
        assert_no_secret_published(&out);
        let res = out.result.expect("a terminal actor result");
        assert!(matches!(res.outcome, ActorOutcome::Completed));
        res.answer
    }

    #[test]
    fn missing_phase_keeps_the_rest_of_a_single_answer() {
        let mut done = message(TURN, Value::Null, FULL);
        done["params"]["item"].as_object_mut().unwrap().remove("phase");
        assert_eq!(result(vec![delta(FIRST), done]), FULL);
    }

    #[test]
    fn null_phase_without_a_delta_still_returns_the_answer() {
        assert_eq!(result(vec![message(TURN, Value::Null, FULL)]), FULL);
    }

    #[test]
    fn a_complete_stream_is_not_repeated_or_replaced_with_unrelated_text() {
        for text in [FULL, "A different answer"] {
            assert_eq!(result(vec![delta(FULL), message(TURN, Value::Null, text)]), FULL);
        }
    }

    #[test]
    fn the_final_body_uses_the_same_visible_text_policy() {
        let answer = result(vec![delta(FIRST), message(TURN, Value::Null, &format!("{FIRST} {LEASE} Done."))]);
        assert!(answer.starts_with(FIRST) && answer.ends_with("Done."));
    }

    #[test]
    fn progress_another_item_or_another_turn_cannot_supply_a_tail() {
        let mut other = message(TURN, Value::Null, FULL);
        other["params"]["item"]["id"] = json!("elsewhere");
        for msg in [message(TURN, json!("commentary"), FULL), other, message("different", Value::Null, FULL)] {
            assert_eq!(result(vec![delta(FIRST), msg]), FIRST);
        }
    }
}
