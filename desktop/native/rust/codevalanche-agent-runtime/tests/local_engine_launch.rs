//! L5b end to end: a Claude Code run over `creator-local` admitted through
//! `launch::environment` against a fake managed engine (lock, status, round
//! RPC and health served by a scripted loopback transport). The run gets an
//! isolated home pointing at the engine, holds exactly one round for its
//! life, releases it when the reservation drops, and is ended by the death
//! watch and the permanent-refusal rule with Node's codes and words.
#[path = "support/private_platform_fixture.rs"]
mod private_platform_fixture;

use codevalanche_agent_runtime::{
    ports::ModelChoice,
    provider_routes::{engine, launch},
};
use codevalanche_loopback_http::proof;
use codevalanche_ai_connections::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

const TOKEN: &str = "synthetic-engine-token-0002";
const LEASE: &str = "synthetic-lease-token-0002";
const PORT: u16 = 11_791;
/// The per-launch identity key this fake engine holds (registered for its port).
const IDENTITY_KEY: &str = "synthetic-identity-key-for-the-fake-engine-0001";
const TAG: &str = "deepseek-r1:14b";
const LABEL: &str = "DeepSeek R1 Distill Qwen 14B";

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

/// The fake engine: what it answers, and every request it saw.
#[derive(Clone)]
struct Engine(Arc<Mutex<State>>);
struct State {
    status: Value,
    alive: bool,
    acquire_binding: Option<Value>,
    seen: Vec<(String, String, Option<String>, Value)>,
    /// The token the engine accepts now (`TOKEN` until it is restarted).
    token: String,
    /// A restart during the run's wait: on the first status read the engine
    /// takes this token and writes it to this lock (the engine's own restart).
    restart_on_status: Option<(String, PathBuf)>,
}
fn binding() -> Value {
    json!({"engineGeneration": 3, "modelGeneration": 7, "planVersion": "a".repeat(64), "contextWindowTokens": 8192})
}
fn loaded() -> Value {
    json!({"status": "ready", "tag": TAG, "modelReady": true, "generation": 3, "modelGeneration": 7, "planVersion": "a".repeat(64),
        "contextWindowTokens": 8192, "planInputsCurrent": true})
}
fn health() -> Value {
    json!({"ok": true, "engineName": "node-llama-cpp", "pid": 4242, "generation": 3, "processStartedAtMs": 1_700_000_000_000u64,
        "executable": "/synthetic/engine-control", "executableIdentity": "100:200"})
}
impl Engine {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(State { status: json!({"runtime": loaded()}), alive: true, acquire_binding: None, seen: Vec::new(), token: TOKEN.to_owned(), restart_on_status: None })))
    }
    fn seen(&self) -> Vec<(String, String, Option<String>, Value)> {
        std::mem::take(&mut self.0.lock().unwrap().seen)
    }
}
fn answer(status: u16, body: Value) -> Result<HttpResponse, TransportError> {
    Ok(HttpResponse { status, headers: Default::default(), body: serde_json::to_vec(&body).unwrap() })
}
impl HttpTransport for Engine {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        assert_eq!(request.purpose, "loopback_runtime");
        let mut state = self.0.lock().unwrap();
        let path = request.url.strip_prefix(&format!("http://127.0.0.1:{PORT}")).expect("only the managed engine is asked").to_owned();
        let token = request.headers.get(engine::TOKEN_HEADER).cloned();
        let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
        // An identity challenge is not one of the run's own requests; it is counted nowhere.
        if !request.headers.contains_key(proof::CHALLENGE_HEADER) {
            state.seen.push((request.method.clone(), path.clone(), token.clone(), body.clone()));
        }
        if !state.alive {
            return Err(TransportError::Upstream);
        }
        let authed = token.as_deref() == Some(state.token.as_str());
        match path.as_str() {
            // The refusal also carries the engine's identity proof when asked for one.
            "/api/health" if !authed => {
                let mut refusal = answer(401, json!({"error": "engine_unauthorized"}))?;
                if let Some(challenge) = request.headers.get(proof::CHALLENGE_HEADER) {
                    refusal.headers.insert(proof::PROOF_HEADER.into(), proof::proof(IDENTITY_KEY, challenge));
                }
                Ok(refusal)
            }
            "/api/health" => answer(200, health()),
            _ if !authed => answer(401, json!({"error": "engine_unauthorized"})),
            "/api/runtime/status" => {
                let status = state.status.clone();
                if let Some((token, lock)) = state.restart_on_status.take() {
                    let mut written: Value = serde_json::from_slice(&std::fs::read(&lock).unwrap()).unwrap();
                    written["token"] = json!(token);
                    std::fs::write(&lock, serde_json::to_vec(&written).unwrap()).unwrap();
                    state.token = token;
                }
                answer(200, status)
            }
            // A model the engine cannot hold: the start is refused with the engine's own reason.
            "/api/runtime/start" => {
                let runtime = state.status["runtime"].clone();
                answer(409, json!({"code": runtime["error"]["code"], "error": runtime["error"]["message"], "runtime": runtime}))
            }
            "/api/runtime/round/acquire" => answer(
                200,
                json!({"ok": true, "acquisitionId": body["acquisitionId"], "leaseToken": LEASE,
                    "instanceBinding": state.acquire_binding.clone().unwrap_or_else(binding), "modelId": TAG, "artifactSha256": "c".repeat(64)}),
            ),
            "/api/runtime/round/release" => answer(200, json!({"ok": true, "acquisitionId": body["acquisitionId"], "released": true})),
            other => panic!("unexpected engine path {other}"),
        }
    }
}

const SLOT_ID: &str = "cvconn_00000001-0000-4000-8000-000000000001";

/// A native slot's configured identity and its managed policy (`enabledForNewRuns`), as the desktop stores them.
fn managed_slot(profile: &std::path::Path, slot: &str, id: &str, enabled: bool) {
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
    let entry = json!({"connectionId": id, "sourceKey": format!("slot:{slot}"), "revision": 1, "label": null, "enabledForNewRuns": enabled, "detached": false});
    std::fs::write(&state, format!("{}\n", json!({"schemaVersion": 1, "storeId": store_id, "entries": [entry], "requests": []}))).unwrap();
    private(&state, 0o600);
}

struct World {
    _dir: tempfile::TempDir,
    profile: PathBuf,
    raw: BTreeMap<String, String>,
    engine: Engine,
    ctx: Context,
}
fn world() -> World {
    proof::register_key(PORT, IDENTITY_KEY);
    let dir = private_platform_fixture::temporary();
    let profile = dir.path().join("profile");
    let engine_root = profile.join("codevalanche-engine");
    std::fs::create_dir_all(&engine_root).unwrap();
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let lock = json!({"pid": 4242, "port": PORT, "token": TOKEN, "startedAt": "2026-11-03T00:00:00.000Z", "engineName": "node-llama-cpp",
        "script": "engine-control", "generation": 3, "processStartedAtMs": 1_700_000_000_000u64, "executable": "/synthetic/engine-control",
        "executableIdentity": "100:200"});
    std::fs::write(engine_root.join("engine.lock"), serde_json::to_vec(&lock).unwrap()).unwrap();
    let raw = BTreeMap::from([
        ("PATH".to_owned(), "/usr/bin".to_owned()),
        ("HOME".to_owned(), home.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
        ("CODEVALANCHE_MANAGED_ENGINE_PORT".to_owned(), PORT.to_string()),
        ("ANTHROPIC_API_KEY".to_owned(), "sk-ant-person-fixture".to_owned()),
        ("MY_OWN_VARIABLE".to_owned(), "mine".to_owned()),
        // The inference-runtime prerequisite the Start checks first (Node: a
        // declared llama-server is ready on every platform).
        ("CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE".to_owned(), "/synthetic/llama-server".to_owned()),
    ]);
    let engine = Engine::new();
    let ctx = Context::new(profile.clone(), raw.clone(), 1_800_000_000_000, Arc::new(engine.clone()), Arc::new(NoCustody)).unwrap();
    World { _dir: dir, profile, raw, engine, ctx }
}
fn choice(model: &str, connection: &str) -> ModelChoice {
    ModelChoice { connection_id: connection.into(), driver_id: engine::DRIVER_ID.into(), model_id: model.into(), harness_id: "claude-code".into() }
}
fn connections() -> Arc<codevalanche_ai_connections::connections_runtime::RuntimeAuthority> {
    codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared()
}
type Admitted = codevalanche_agent_runtime::error::AgentResult<(BTreeMap<String, String>, Option<engine::EngineHold>)>;
fn admit(world: &World, choice: &ModelChoice) -> Admitted {
    admit_run(world, choice, "run-1", &|| false)
}
fn admit_run(world: &World, choice: &ModelChoice, run_id: &str, cancelled: &dyn Fn() -> bool) -> Admitted {
    let route = launch::route_of("claude-code", engine::DRIVER_ID).expect("the managed engine route");
    launch::environment(
        route,
        &launch::LaunchInput {
            ctx: &world.ctx,
            raw_env: &world.raw,
            choice,
            workspace_id: "ws",
            conversation_id: "conversation",
            run_id,
            request: &Value::Null,
            projects: None,
            starter: Arc::new(engine::AdoptOnly),
            cancelled,
            connections: connections(),
            notice: None,
            cache_authority: None,
        },
    )
}
fn paths(seen: &[(String, String, Option<String>, Value)]) -> Vec<String> {
    seen.iter().map(|(method, path, _, _)| format!("{method} {path}")).collect()
}

// Keep the normal synthetic engine, only script a deadline at a particular
// stage of its health exchange. A timed-out challenge never admits a request.
struct SlowProbe {
    engine: Engine,
    challenge: AtomicBool,
    remaining: std::sync::atomic::AtomicUsize,
}
impl SlowProbe {
    fn delay(&self, challenge: bool, times: usize) {
        self.challenge.store(challenge, Ordering::SeqCst);
        self.remaining.store(times, Ordering::SeqCst);
    }
}
impl HttpTransport for SlowProbe {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let challenge = request.headers.contains_key(proof::CHALLENGE_HEADER);
        if request.url.ends_with("/api/health")
            && challenge == self.challenge.load(Ordering::SeqCst)
            && self.remaining.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1)).is_ok()
        {
            assert_eq!(request.timeout_ms, engine::PROBE_TIMEOUT_MS);
            assert_eq!(request.headers.contains_key(engine::TOKEN_HEADER), !challenge);
            return Err(TransportError::Timeout);
        }
        self.engine.execute(request)
    }
}

fn probe_hold(world: &World) -> (Arc<SlowProbe>, engine::EngineHold) {
    let probe = Arc::new(SlowProbe {
        engine: world.engine.clone(),
        challenge: AtomicBool::new(true),
        remaining: std::sync::atomic::AtomicUsize::new(0),
    });
    let grant = engine::Grant {
        base: format!("http://127.0.0.1:{PORT}"),
        engine_root: world.profile.join("codevalanche-engine"),
        token: TOKEN.to_owned(),
    };
    let hold = engine::EngineHold::new(
        None, engine::Binding::from_reply(&binding()).unwrap(), TAG.into(),
        grant, probe.clone(), false, true,
    );
    (probe, hold)
}

#[test]
fn a_slow_engine_probe_does_not_report_a_stopped_engine() {
    let world = world();
    let (probe, hold) = probe_hold(&world);
    probe.delay(true, 1);
    let status = engine::read_state(probe.as_ref(), &hold.base, &hold.engine_root);
    assert_eq!(status.status_read, engine::StatusRead::TimedOut);
    assert_eq!(status.status, "unknown");
    assert!(world.engine.seen().is_empty());

    probe.delay(true, 1);
    assert!(!engine::identity_proven(probe.as_ref(), &hold.base));
    probe.delay(true, 1);
    assert!(engine::client_token(probe.as_ref(), &hold.base, &hold.engine_root).is_none());
    probe.delay(false, 1);
    assert!(!engine::endpoint_trusted(probe.as_ref(), &hold.base, &hold.engine_root));
    assert!(world.engine.seen().is_empty());

    struct DuringLoad<'a> {
        probe: &'a SlowProbe,
        hold: &'a engine::EngineHold,
        clock: std::cell::Cell<u64>,
    }
    impl engine::ReadyDeps for DuringLoad<'_> {
        fn read(&self) -> engine::RuntimeState {
            engine::read_state(self.probe, &self.hold.base, &self.hold.engine_root)
        }
        fn start(&self, _: &str, _: bool) -> engine::StartOutcome {
            panic!("a loading engine must not be started twice")
        }
        fn sleep(&self, ms: u64) {
            if self.clock.get() == 0 {
                self.probe.delay(true, 2);
                self.probe.engine.0.lock().unwrap().status = json!({"runtime": loaded()});
            }
            self.clock.set(self.clock.get() + ms);
        }
        fn now_ms(&self) -> u64 { self.clock.get() }
        fn cancelled(&self) -> bool { false }
    }
    world.engine.0.lock().unwrap().status = json!({"runtime":{"status":"starting","tag":TAG}});
    let deps = DuringLoad { probe: probe.as_ref(), hold: &hold, clock: std::cell::Cell::new(0) };
    let ready = engine::wait_model_ready(&engine::ReadyInput {
        model_id: TAG, model_tag: TAG, model_label: LABEL, replan_if_stale: false,
        timeout_ms: engine::READY_TIMEOUT_MS, poll_ms: engine::READY_POLL_MS,
    }, &deps);
    assert_eq!(ready.to_json()["instanceBinding"], binding());
    assert_eq!(paths(&world.engine.seen()), ["GET /api/runtime/status", "GET /api/runtime/status"]);

    // A single missed deadline before spawn is recoverable. Only a new
    // successful proof and an exact binding can let this run proceed.
    probe.delay(true, 1);
    assert_eq!(hold.assert_instance(), Ok(()));
    assert_eq!(paths(&world.engine.seen()), ["GET /api/runtime/status"]);
    probe.delay(true, 2);
    assert!(hold.assert_instance().is_err());
    assert!(world.engine.seen().is_empty());
    world.engine.0.lock().unwrap().status["runtime"]["modelGeneration"] = json!(8);
    probe.delay(true, 1);
    assert_eq!(hold.assert_instance(), Err("local_engine_instance_changed"));
}

#[test]
fn a_slow_health_check_does_not_end_the_run() {
    let world = world();
    let (probe, hold) = probe_hold(&world);
    for challenge in [true, false] {
        probe.delay(challenge, 1);
        hold.watch.observe_retry(Some(1), "waiting".into());
        hold.watch.idle(Duration::from_secs(5));
        assert_eq!(probe.remaining.load(Ordering::SeqCst), 0);
        assert!(hold.verdict().is_none());
        assert!(!hold.watch.settled());
    }
    world.engine.0.lock().unwrap().alive = false;
    hold.watch.observe_retry(Some(2), "stopped".into());
    hold.watch.idle(Duration::from_secs(5));
    assert_eq!(hold.verdict().unwrap().0, "local_engine_unavailable");
}

#[test]
fn small_context_keeps_room_for_summary() {
    for window in [32_768u64, 40_960, 49_152, 65_536] {
        let world = world();
        {
            let mut state = world.engine.0.lock().unwrap();
            state.status["runtime"]["contextWindowTokens"] = json!(window);
            let mut admitted = binding();
            admitted["contextWindowTokens"] = json!(window);
            state.acquire_binding = Some(admitted);
        }
        let (env, hold) = admit(&world, &choice(TAG, "local")).expect("admitted");
        let hold = hold.expect("managed engine round");
        assert_eq!(hold.binding.context_window_tokens, window);
        assert_eq!(env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], window.to_string());
        assert_eq!(env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], window.to_string());
        assert!(!env.contains_key("CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT"));
        let output = env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"].parse::<u64>().unwrap();
        if window < 49_152 {
            assert_eq!(output, 4096);
            assert!(window - output >= 15_000 + 13_000);
        } else {
            assert_eq!(output, window / 4);
        }
    }
}

#[test]
fn a_claude_run_holds_one_round_and_releases_it_with_the_reservation() {
    let world = world();
    let (env, hold) = admit(&world, &choice(TAG, "local")).expect("admitted");
    let hold = hold.expect("a managed-engine run holds the engine");
    // The isolated home points Claude Code at the engine, keyed by the engine's
    // token; the person's own key and environment are kept as their terminal has them.
    assert_eq!(env["ANTHROPIC_BASE_URL"], format!("http://127.0.0.1:{PORT}"));
    assert_eq!(env["ANTHROPIC_API_KEY"], TOKEN);
    assert_eq!(env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "8192");
    // 1.1.80.1: window enforcement stays on so Claude Code compacts proactively
    // before hitting the engine's context wall instead of looping on 400/length.
    assert!(!env.contains_key("CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT"), "window enforcement must remain enabled: {env:?}");
    assert_eq!(env["MY_OWN_VARIABLE"], "mine");
    assert!(!env.contains_key("CODEVALANCHE_DESKTOP_USER_DATA_DIR"), "{env:?}");
    let custom_headers = env
        .get("ANTHROPIC_CUSTOM_HEADERS")
        .expect("Claude Code on local engine must receive X-Codevalanche-Round-* via ANTHROPIC_CUSTOM_HEADERS");
    assert!(custom_headers.contains("X-Codevalanche-Round-Contract: v1"), "{custom_headers}");
    assert!(custom_headers.contains("X-Codevalanche-Round-Acquisition-Id: "), "{custom_headers}");
    assert!(custom_headers.contains(&format!("X-Codevalanche-Round-Lease-Token: {LEASE}")), "{custom_headers}");
    assert!(custom_headers.contains("X-Codevalanche-Instance-Binding: "), "{custom_headers}");
    assert_eq!(hold.secrets(), vec![TOKEN.to_owned(), LEASE.to_owned()]);
    assert_eq!(hold.tag, TAG);
    assert_eq!(hold.binding.to_json(), binding());
    assert!(!hold.revalidate_before_spawn, "Node's Claude route does not revalidate before the spawn");
    assert_eq!(hold.assert_instance(), Ok(()));

    let seen = world.engine.seen();
    assert_eq!(paths(&seen), ["GET /api/runtime/status", "POST /api/runtime/round/acquire"]);
    assert!(seen.iter().all(|(_, _, token, _)| token.as_deref() == Some(TOKEN)));
    let acquire = &seen[1].3;
    assert_eq!(acquire["model"], TAG);
    assert_eq!(acquire["instanceBinding"], binding());
    assert_eq!(acquire["ownerPid"], json!(std::process::id()));
    let acquisition = acquire["acquisitionId"].as_str().unwrap().to_owned();
    assert!(engine::is_uuid(&acquisition));

    // No verdict while the run is healthy; a retry the engine survives is not one.
    assert_eq!(hold.verdict(), None);
    hold.observe(&json!({"attempt": 1, "status": 503, "code": null, "reason": "HTTP 503", "permanent": false}));
    hold.watch.idle(Duration::from_secs(5));
    assert_eq!(hold.verdict(), None);
    // The identity challenge is not counted, so the watch's trust check is its one authenticated read.
    assert_eq!(paths(&world.engine.seen()), ["GET /api/health"]);

    drop(hold);
    let seen = world.engine.seen();
    assert_eq!(paths(&seen), ["POST /api/runtime/round/release"]);
    assert_eq!(seen[0].3, json!({"acquisitionId": acquisition, "leaseToken": LEASE, "ownerPid": std::process::id()}));
}

#[test]
fn the_engine_dying_mid_run_ends_it_with_nodes_sentence() {
    let world = world();
    let (_, hold) = admit(&world, &choice(TAG, "local")).unwrap();
    let hold = hold.unwrap();
    world.engine.seen();
    world.engine.0.lock().unwrap().alive = false;
    hold.observe(&json!({"attempt": 2, "status": null, "code": null, "reason": "connection refused", "permanent": false}));
    hold.watch.idle(Duration::from_secs(5));
    let (code, message) = hold.verdict().expect("the engine was confirmed gone");
    assert_eq!(code, "local_engine_unavailable");
    assert_eq!(message, engine::death_message("Claude Code", Some(2), "connection refused"));
    assert!(!message.contains(TOKEN) && !message.contains(LEASE));
    // One verdict: a later retry asks nothing more.
    hold.observe(&json!({"attempt": 3, "status": null, "code": null, "reason": "again", "permanent": false}));
    hold.watch.idle(Duration::from_secs(5));
    assert_eq!(hold.verdict().unwrap().1, message);
}

#[test]
fn a_permanent_refusal_ends_the_run_once() {
    let world = world();
    let (_, hold) = admit(&world, &choice(TAG, "local")).unwrap();
    let hold = hold.unwrap();
    hold.observe(&json!({"attempt": 1, "status": 400, "code": null, "reason": "HTTP 400 · context too long", "permanent": true}));
    hold.watch.idle(Duration::from_secs(5));
    assert_eq!(
        hold.verdict(),
        Some(("claude_cli_local_engine_refused".into(), "The Codevalanche Local AI Engine refused this run and retrying cannot change that: HTTP 400 · context too long".into()))
    );
    hold.observe(&json!({"attempt": 2, "status": 429, "code": "slot_queue_full", "reason": "busy", "permanent": true}));
    hold.watch.idle(Duration::from_secs(5));
    assert_eq!(hold.verdict().unwrap().0, "claude_cli_local_engine_refused");
    // The turn is over: its round and its place on the engine go back
    // (check of 1.1.58: local turns take the engine one at a time).
    drop(hold);

    let world = self::world();
    let (_, hold) = admit(&world, &choice(TAG, "local")).unwrap();
    let hold = hold.unwrap();
    hold.observe(&json!({"attempt": 1, "status": 429, "code": "slot_queue_full", "reason": "busy", "permanent": true}));
    hold.watch.idle(Duration::from_secs(5));
    assert_eq!(hold.verdict().unwrap().0, "slot_queue_full");
}

#[test]
fn admission_refusals_keep_nodes_codes_and_words() {
    // No lock: the engine is not running.
    let world = world();
    std::fs::remove_file(world.profile.join("codevalanche-engine").join("engine.lock")).unwrap();
    let refused = admit(&world, &choice(TAG, "local")).err().unwrap();
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("local_engine_unavailable", "Codevalanche Local AI Engine is not running, so Claude Code cannot execute this local model."));
    assert!(world.engine.seen().is_empty());

    // The control plane does not answer. Deviation from Node (which took the
    // lock's token on trust and failed later at the load): an occupant that
    // cannot prove its identity is never sent the token, so a silent engine is
    // "not running" with the same code and sentence as an absent lock.
    let world = self::world();
    world.engine.0.lock().unwrap().alive = false;
    let refused = admit(&world, &choice(TAG, "local")).err().unwrap();
    assert_eq!(refused.code, "local_engine_unavailable");
    assert_eq!(refused.message, "Codevalanche Local AI Engine is not running, so Claude Code cannot execute this local model.");

    // The engine's own load failure.
    let world = self::world();
    world.engine.0.lock().unwrap().status = json!({"runtime": {"status": "error", "tag": TAG, "error": {"code": "local_model_crashed", "message": "The model stopped."}}});
    let refused = admit(&world, &choice(TAG, "local")).err().unwrap();
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("local_model_crashed", "The model stopped."));

    // A round under another instance is released and refused.
    let world = self::world();
    world.engine.0.lock().unwrap().acquire_binding = Some(json!({"engineGeneration": 4, "modelGeneration": 7, "planVersion": "a".repeat(64), "contextWindowTokens": 8192}));
    let refused = admit(&world, &choice(TAG, "local")).err().unwrap();
    assert_eq!(refused.code, "local_round_lease_binding_mismatch");
    assert_eq!(paths(&world.engine.seen()), ["GET /api/runtime/status", "POST /api/runtime/round/acquire", "POST /api/runtime/round/release"]);

    // Not a served model, a model the runtime cannot name, a managed connection.
    let world = self::world();
    let refused = admit(&world, &choice("", "local")).err().unwrap();
    assert_eq!(refused.code, "local_harness_engine_only");
    assert_eq!(refused.message, engine::engine_only_message(true));
    let refused = admit(&world, &choice("not-installed:1b", "local")).err().unwrap();
    assert_eq!(refused.code, "local_round_lease_binding_unavailable");
    // A managed connection of the engine's slot that no longer allows new tasks.
    managed_slot(&world.profile, "creator-local", SLOT_ID, false);
    let refused = admit(&world, &choice(TAG, SLOT_ID)).err().unwrap();
    assert_eq!(refused.code, "managed_connection_new_run_unavailable");
    assert_eq!(refused.message, "This connection cannot start a new task. Open AI Connections to check or enable it, then try again.");
    assert!(world.engine.seen().is_empty());
    // Allowed again, the run is admitted under the slot's connection.
    managed_slot(&world.profile, "creator-local", SLOT_ID, true);
    assert!(admit(&world, &choice(TAG, SLOT_ID)).is_ok());
    // L5f: Codex over the managed engine is routed too (`codex_engine_launch`).
    assert!(matches!(launch::route_of("codex", engine::DRIVER_ID), Some(launch::Route::Engine)));
}

#[test]
fn runs_waiting_on_one_load_share_it_and_a_stopped_one_leaves_alone() {
    let world = world();
    world.engine.0.lock().unwrap().status = json!({"runtime": {"status": "starting", "tag": TAG, "modelReady": false, "generation": 3}});
    let stop = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let first = scope.spawn(|| admit_run(&world, &choice(TAG, "local"), "run-1", &|| false));
        let until = Instant::now() + Duration::from_secs(5);
        while world.engine.0.lock().unwrap().seen.is_empty() {
            assert!(Instant::now() < until, "the first run reads the engine");
            std::thread::sleep(Duration::from_millis(5));
        }
        std::thread::sleep(Duration::from_millis(50));
        let second = scope.spawn(|| admit_run(&world, &choice(TAG, "local"), "run-2", &|| stop.load(Ordering::SeqCst)));
        std::thread::sleep(Duration::from_millis(250));
        // Check of 1.1.58: local turns take the engine one at a time, so the
        // second run waits for its turn behind the first. Stopped while it
        // waits, it leaves at once, and the first keeps waiting for the load.
        let stopped = Instant::now();
        stop.store(true, Ordering::SeqCst);
        let refused = second.join().unwrap().err().expect("the stopped run is refused");
        assert!(stopped.elapsed() < Duration::from_millis(500), "{:?}", stopped.elapsed());
        assert_eq!(refused.code, "local_engine_model_wait_aborted");
        assert_eq!(refused.message, format!("The run was cancelled while {LABEL} waited for its turn."));
        assert!(!first.is_finished());
        world.engine.0.lock().unwrap().status = json!({"runtime": loaded()});
        let (_, hold) = first.join().unwrap().expect("the first run is admitted once the model is ready");
        assert!(hold.is_some());
    });
    // No Start (the engine was already loading this model), one round,
    // released with the first run's hold: the stopped run never read the
    // engine nor asked for a round.
    let seen = world.engine.seen();
    let calls: Vec<String> = paths(&seen).into_iter().filter(|p| p != "GET /api/runtime/status").collect();
    assert_eq!(calls, ["POST /api/runtime/round/acquire", "POST /api/runtime/round/release"]);
}

/// Starts the fake engine again when asked a second time (the first ask is
/// the run's own admission, with the engine still up).
struct Reviver {
    engine: Engine,
    asked: std::sync::atomic::AtomicUsize,
}
impl engine::EngineStarter for Reviver {
    fn ensure_started(&self, _: &str, _: &std::path::Path) {
        if self.asked.fetch_add(1, Ordering::SeqCst) > 0 {
            let mut state = self.engine.0.lock().unwrap();
            state.alive = true;
            state.status = json!({"runtime": loaded()});
        }
    }
}

#[test]
fn an_engine_that_died_while_a_run_waited_is_started_again_and_the_run_answers() {
    // Check of 1.1.58: sleep and resume, or a driver reset, killed the engine
    // while the model loaded; the run said "not running" and ended.
    let world = world();
    world.engine.0.lock().unwrap().status = json!({"runtime": {"status": "starting", "tag": TAG, "modelReady": false, "generation": 3}});
    let starter = Arc::new(Reviver { engine: world.engine.clone(), asked: std::sync::atomic::AtomicUsize::new(0) });
    let route = launch::route_of("claude-code", engine::DRIVER_ID).expect("the managed engine route");
    let killer = world.engine.clone();
    let admitted = std::thread::scope(|scope| {
        scope.spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            killer.0.lock().unwrap().alive = false;
        });
        launch::environment(
            route,
            &launch::LaunchInput {
                ctx: &world.ctx,
                raw_env: &world.raw,
                choice: &choice(TAG, "local"),
                workspace_id: "ws",
                conversation_id: "conversation",
                run_id: "run-revived",
                request: &Value::Null,
                projects: None,
                starter: starter.clone(),
                cancelled: &|| false,
                connections: connections(),
                notice: None,
                cache_authority: None,
            },
        )
    });
    let (_, hold) = admitted.expect("the run is admitted on the engine started again");
    assert!(hold.is_some());
    assert_eq!(starter.asked.load(Ordering::SeqCst), 2, "asked once at admission, once after the engine died");
}

/// Counts what it is asked for and never brings the engine back.
#[derive(Default)]
struct NeverStarts(std::sync::atomic::AtomicUsize);
impl engine::EngineStarter for NeverStarts {
    fn ensure_started(&self, _: &str, _: &std::path::Path) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

#[test]
fn an_engine_that_cannot_start_again_is_not_asked_for_in_a_loop() {
    let world = world();
    world.engine.0.lock().unwrap().alive = false;
    let starter = Arc::new(NeverStarts::default());
    let route = launch::route_of("claude-code", engine::DRIVER_ID).expect("the managed engine route");
    let refused = launch::environment(
        route,
        &launch::LaunchInput {
            ctx: &world.ctx,
            raw_env: &world.raw,
            choice: &choice(TAG, "local"),
            workspace_id: "ws",
            conversation_id: "conversation",
            run_id: "run-dead",
            request: &Value::Null,
            projects: None,
            starter: starter.clone(),
            cancelled: &|| false,
            connections: connections(),
            notice: None,
            cache_authority: None,
        },
    )
    .err()
    .expect("a dead engine refuses the run");
    assert_eq!(refused.code, "local_engine_unavailable");
    assert_eq!(starter.0.load(Ordering::SeqCst), 1, "a failed start is not repeated by itself");
}

#[test]
fn a_run_whose_wait_restarted_the_engine_gives_claude_code_the_new_token() {
    // 1.1.79.2 (6 Dec 2026): the first local run after an update upgraded the
    // old llama pack during its wait and restarted the engine; Claude Code was
    // handed the token minted before the restart and every request got 401
    // engine_unauthorized ("The local model's engine could not start").
    let world = world();
    let lock = world.profile.join("codevalanche-engine").join("engine.lock");
    world.engine.0.lock().unwrap().restart_on_status = Some(("synthetic-engine-token-after-restart".to_owned(), lock));
    let (env, hold) = admit(&world, &choice(TAG, "local")).expect("admitted on the restarted engine");
    assert_eq!(env["ANTHROPIC_API_KEY"], "synthetic-engine-token-after-restart");
    assert!(hold.expect("a managed-engine run holds the engine").secrets().contains(&"synthetic-engine-token-after-restart".to_owned()));
}
