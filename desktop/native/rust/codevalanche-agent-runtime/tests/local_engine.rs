//! L5b: `provider_routes::engine` against the frozen answers of the earlier
//! implementation (`tests/fixtures/fn3-agent-runtime/local-engine-node.json`):
//! runtime status and instance binding, the model-ready wait, the round lease
//! over its HTTP transport, and who is sent the engine's token.
use codevalanche_agent_runtime::provider_routes::{
    engine::{self, Binding, HttpRoundTransport, Ready, ReadyDeps, ReadyInput, Release, RuntimeState, StartOutcome, StatusRead},
    env::Env,
};
use codevalanche_loopback_http::proof;
use codevalanche_ai_connections::{HttpRequest, HttpResponse, HttpTransport, TransportError};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

fn fixture() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/local-engine-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("the local engine fixture")).expect("json")
}

fn env_of(value: &Value) -> Env {
    value.as_object().into_iter().flatten().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_owned())).collect()
}

/// A scripted engine: answers by a closure, records what it was asked.
struct Scripted {
    /// A program that took the port: it copies the engine's answers but cannot prove anything.
    impostor: bool,
    /// The scripted engine answers an identity challenge itself (a refusal
    /// carrying its proof) instead of handing it to the Node-recorded script.
    intercept: bool,
    answer: Box<dyn Fn(&HttpRequest) -> Result<HttpResponse, TransportError> + Send + Sync>,
    seen: Mutex<Vec<HttpRequest>>,
}
impl Scripted {
    fn new(answer: impl Fn(&HttpRequest) -> Result<HttpResponse, TransportError> + Send + Sync + 'static) -> Arc<Self> {
        proof::register_key(11777, IDENTITY_KEY);
        Arc::new(Self { impostor: false, intercept: true, answer: Box::new(answer), seen: Mutex::new(Vec::new()) })
    }
    /// The Node-recorded script answers every request, challenges included.
    fn new_raw(answer: impl Fn(&HttpRequest) -> Result<HttpResponse, TransportError> + Send + Sync + 'static) -> Arc<Self> {
        proof::register_key(11777, IDENTITY_KEY);
        Arc::new(Self { impostor: false, intercept: false, answer: Box::new(answer), seen: Mutex::new(Vec::new()) })
    }
    fn impostor(answer: impl Fn(&HttpRequest) -> Result<HttpResponse, TransportError> + Send + Sync + 'static) -> Arc<Self> {
        proof::register_key(11777, IDENTITY_KEY);
        Arc::new(Self { impostor: true, intercept: true, answer: Box::new(answer), seen: Mutex::new(Vec::new()) })
    }
    fn seen(&self) -> Vec<HttpRequest> {
        std::mem::take(&mut *self.seen.lock().unwrap())
    }
}
/// The per-launch identity key the scripted engine holds, registered for the
/// port every scripted case uses.
const IDENTITY_KEY: &str = "synthetic-identity-key-for-the-scripted-engine-01";
impl HttpTransport for Scripted {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        if self.intercept && request.headers.contains_key(proof::CHALLENGE_HEADER) {
            let challenge = &request.headers[proof::CHALLENGE_HEADER];
            let mut headers = std::collections::BTreeMap::new();
            if !self.impostor {
                headers.insert(proof::PROOF_HEADER.to_owned(), proof::proof(IDENTITY_KEY, challenge));
            }
            return Ok(HttpResponse { status: 401, headers, body: br#"{"error":"engine_unauthorized"}"#.to_vec() });
        }
        let mut out = (self.answer)(&request);
        // An engine that holds the key answers a challenge with its proof, on
        // whatever refusal it gives; the Node-recorded scripts know nothing of it.
        if let (Some(challenge), Ok(response)) = (request.headers.get(proof::CHALLENGE_HEADER), out.as_mut()) {
            if !self.impostor {
                response.headers.insert(proof::PROOF_HEADER.into(), proof::proof(IDENTITY_KEY, challenge));
            }
        }
        self.seen.lock().unwrap().push(request);
        out
    }
}
fn respond(answer: &Value) -> Result<HttpResponse, TransportError> {
    if answer["throws"] == true {
        return Err(TransportError::Upstream);
    }
    if answer["timeout"] == true {
        return Err(TransportError::Timeout);
    }
    let body = match &answer["body"] {
        Value::String(text) => text.clone().into_bytes(),
        other => serde_json::to_vec(other).unwrap(),
    };
    Ok(HttpResponse { status: answer["status"].as_u64().unwrap() as u16, headers: Default::default(), body })
}
fn token_mark(request: &HttpRequest, token: &str) -> Value {
    match request.headers.get(engine::TOKEN_HEADER) {
        None => Value::Null,
        Some(t) if t == token => json!("<token>"),
        Some(_) => json!("<other>"),
    }
}

struct Sandbox {
    _dir: tempfile::TempDir,
    root: PathBuf,
}
fn sandbox() -> Sandbox {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("user-data").join("codevalanche-engine");
    std::fs::create_dir_all(&root).unwrap();
    Sandbox { _dir: dir, root }
}
fn write_lock(root: &Path, lock: Option<&Value>) {
    let file = root.join("engine.lock");
    match lock {
        Some(lock) => std::fs::write(file, serde_json::to_vec(lock).unwrap()).unwrap(),
        None => {
            let _ = std::fs::remove_file(file);
        }
    }
}

fn loaded_binding(fx: &Value) -> Binding {
    Binding::from_reply(&fx["lease"]["binding"]).expect("the fixture binding")
}

/// The oracle's scripted dependencies, replayed: the same reads, the same
/// start answers, a fake clock moved only by the wait's own sleeps.
struct ScriptedReady {
    reads: Vec<Value>,
    starts: Vec<Value>,
    read_at: Cell<usize>,
    start_at: Cell<usize>,
    clock: Cell<u64>,
    calls: RefCell<Vec<Value>>,
    cancelled: bool,
}
fn state_of(read: &Value) -> RuntimeState {
    match read["read"].as_str() {
        Some("timed_out") => RuntimeState::unknown(),
        Some("unavailable") => RuntimeState::stopped(false, StatusRead::Unavailable),
        _ => engine::normalize(Some(&read["raw"]).filter(|v| !v.is_null()), true, StatusRead::Answered),
    }
}
impl ReadyDeps for ScriptedReady {
    fn read(&self) -> RuntimeState {
        let at = self.read_at.get();
        self.read_at.set(at + 1);
        self.calls.borrow_mut().push(json!({"op": "read"}));
        state_of(&self.reads[at.min(self.reads.len() - 1)])
    }
    fn start(&self, model_id: &str, replan: bool) -> StartOutcome {
        let at = self.start_at.get();
        self.start_at.set(at + 1);
        let next = self.starts.get(at).unwrap_or_else(|| panic!("unscripted start"));
        self.calls.borrow_mut().push(json!({"op": "start", "modelId": model_id, "replan": replan}));
        StartOutcome {
            ok: next["ok"] == true,
            error: next["error"].as_str().map(str::to_owned),
            message: Some(next["message"].as_str().unwrap_or("").to_owned()),
            runtime: engine::normalize(Some(&next["runtime"]).filter(|v| !v.is_null()), true, StatusRead::Answered),
        }
    }
    fn sleep(&self, ms: u64) {
        self.calls.borrow_mut().push(json!({"op": "sleep", "ms": ms}));
        self.clock.set(self.clock.get() + ms);
    }
    fn now_ms(&self) -> u64 {
        self.clock.get()
    }
    fn cancelled(&self) -> bool {
        self.cancelled
    }
}

fn release_json(release: Release) -> Value {
    match release {
        Release::Released => json!({"state": "released"}),
        Release::Unknown => json!({"state": "release_unknown", "code": "local_round_lease_release_unknown"}),
    }
}

/// No token reaches an outcome, a message or a code: only requests carry it.
#[test]
fn synthetic_tokens_stay_out_of_outcomes() {
    let fx = fixture();
    let (token, lease) = (fx["tokens"]["engine"].as_str().unwrap(), fx["tokens"]["lease"].as_str().unwrap());
    for section in ["ready", "death", "tags", "sentences", "normalize", "trust"] {
        let text = fx[section].to_string();
        assert!(!text.contains(token) && !text.contains(lease), "{section}");
    }
    for case in fx["lease"]["cases"].as_array().unwrap() {
        let text = format!("{}{}", case["outcome"], case["releaseOutcome"]);
        assert!(!text.contains(token) && !text.contains(lease));
    }
}

/// A program that took the engine's port: it copies every answer, including the
/// 401 `engine_unauthorized`, but cannot prove it holds the launch key. It is
/// never sent the token, by any sender.
#[test]
fn an_impostor_on_the_engine_port_is_never_sent_the_token() {
    let fx = fixture();
    let token = fx["tokens"]["engine"].as_str().unwrap().to_owned();
    let mut lock = fx["health"]["lock"].clone();
    lock["port"] = json!(11777);
    let sb = sandbox();
    write_lock(&sb.root, Some(&lock));
    let healthy = fx["health"]["cases"].as_array().unwrap().iter().find(|c| c["matches"] == true).expect("a matching health document")["health"].clone();
    let transport = Scripted::impostor(move |r| {
        // It would gladly accept the token and say everything is fine.
        if r.headers.contains_key(engine::TOKEN_HEADER) {
            return respond(&json!({"status": 200, "body": healthy.clone()}));
        }
        respond(&json!({"status": 401, "body": {"error": "engine_unauthorized"}}))
    });
    let base = "http://127.0.0.1:11777";
    assert!(!engine::endpoint_trusted(transport.as_ref(), base, &sb.root));
    assert!(engine::proven_token(transport.as_ref(), base, &sb.root).is_none());
    assert_eq!(engine::read_state(transport.as_ref(), base, &sb.root).to_json()["engineReachable"], json!(false));
    assert!(!engine::send_action(transport.as_ref(), base, &sb.root, "start", &json!({"model": "m"})).ok);
    let round = HttpRoundTransport { transport: transport.clone(), base: base.into(), engine_root: sb.root.clone(), owner_pid: 1 };
    let _ = round;
    for request in transport.seen() {
        assert!(!request.headers.contains_key(engine::TOKEN_HEADER), "the token reached the impostor: {} {}", request.method, request.url);
        assert_ne!(request.headers.get(engine::TOKEN_HEADER), Some(&token));
    }
    // And a port this app started no engine on (no key at all) is refused outright.
    let mut other = lock.clone();
    other["port"] = json!(11778);
    write_lock(&sb.root, Some(&other));
    let silent = Scripted::new_raw(|_| respond(&json!({"status": 401, "body": {"error": "engine_unauthorized"}})));
    assert!(engine::proven_token(silent.as_ref(), "http://127.0.0.1:11778", &sb.root).is_none());
    assert!(silent.seen().iter().all(|r| !r.headers.contains_key(engine::TOKEN_HEADER)));
}

/// Every answer the engine gives about its model, and whether it is still the
/// instance a run was admitted on.
#[test]
fn every_frozen_engine_state_reads_the_same_and_names_its_instance() {
    let fx = fixture();
    let loaded = loaded_binding(&fx);
    let mut kept = 0;
    for case in fx["normalize"].as_array().unwrap() {
        let reachable = case["reachable"] == true;
        let read = if reachable { StatusRead::Answered } else { StatusRead::Unavailable };
        let state = engine::normalize(Some(&case["raw"]), reachable, read);
        let read = state.to_json();
        for (field, wanted) in case["state"].as_object().unwrap() {
            assert_eq!(&read[field], wanted, "{}: {field}", case["name"]);
        }
        let binding = engine::read_binding(&state);
        assert_eq!(binding.map_or(Value::Null, |b| b.to_json()), case["binding"], "{}", case["name"]);
        let matches = engine::instance_matches(&loaded, &state, "qwen-test");
        assert_eq!(matches, case["matchesLoaded"].as_bool().unwrap(), "{}", case["name"]);
        kept += usize::from(matches);
    }
    assert!(kept > 0);
}

/// The wait for a model: what it reads, when it asks for a load, how long it
/// waits and which of the failures it reports.
#[test]
fn every_frozen_wait_for_a_model_makes_the_same_calls_and_ends_the_same() {
    let fx = fixture();
    let ready = &fx["ready"];
    let wait = |replan: bool, timeout_ms: u64, deps: &ScriptedReady| {
        let input = ReadyInput {
            model_id: "creator-local:qwen-test",
            model_tag: "qwen-test",
            model_label: "Qwen Test",
            replan_if_stale: replan,
            timeout_ms,
            poll_ms: ready["pollMs"].as_u64().unwrap(),
        };
        engine::wait_model_ready(&input, deps)
    };
    let scripted = |case: &Value, cancelled: bool| ScriptedReady {
        reads: case["reads"].as_array().cloned().unwrap_or_default(),
        starts: case["starts"].as_array().cloned().unwrap_or_default(),
        read_at: Cell::new(0),
        start_at: Cell::new(0),
        clock: Cell::new(0),
        calls: RefCell::default(),
        cancelled,
    };
    for case in ready["cases"].as_array().unwrap() {
        let deps = scripted(case, false);
        let outcome = wait(case["replan"] == true, case["timeoutMs"].as_u64().unwrap(), &deps);
        assert_eq!(outcome.to_json(), case["outcome"], "{}", case["name"]);
        assert_eq!(Value::from(deps.calls.into_inner()), case["calls"], "{}", case["name"]);
    }
    let deps = scripted(&Value::Null, true);
    let stopped: Ready = wait(true, ready["timeoutMs"].as_u64().unwrap(), &deps);
    assert_eq!(stopped.to_json(), ready["cancelled"]);
    assert!(deps.calls.into_inner().is_empty(), "a stopped run asks the engine for nothing");
}

/// The engine's round, over its own calls: what holds, what is refused, and
/// that whatever the engine may hold is given back once.
#[test]
fn every_frozen_round_asks_and_gives_back_the_same() {
    let fx = fixture();
    let token = fx["tokens"]["engine"].as_str().unwrap();
    let id = fx["lease"]["acquisitionId"].as_str().unwrap();
    let wanted = loaded_binding(&fx);
    let mut lock = fx["health"]["lock"].clone();
    lock["port"] = json!(11777);
    proof::register_key(11777, IDENTITY_KEY);
    for case in fx["lease"]["cases"].as_array().unwrap() {
        let name = &case["name"];
        let sb = sandbox();
        if name != "noAuth" {
            write_lock(&sb.root, Some(&lock));
        }
        let script = case["script"].clone();
        let transport = Scripted::new(move |r| respond(&script[r.url.rsplit('/').next().unwrap()]));
        let round = Arc::new(HttpRoundTransport { transport: transport.clone(), base: "http://127.0.0.1:11777".into(), engine_root: sb.root.clone(), owner_pid: 77 });
        let (outcome, released) = match engine::retain(round, "qwen-test", "round", &wanted, id, &|| false) {
            Ok(lease) => {
                let released = release_json(lease.release());
                assert!(lease.token().is_some());
                (json!({"ok": true, "binding": lease.binding.to_json(), "tokenHeld": true, "release": released}), released)
            }
            Err((code, released)) => (json!({"ok": false, "code": code}), released.map_or(Value::Null, release_json)),
        };
        assert_eq!(outcome, case["outcome"], "{name}");
        assert_eq!(released, case["releaseOutcome"], "{name}");
        // A release that was not confirmed is asked again when the round is let go.
        let mut asked: Vec<Value> = transport
            .seen()
            .iter()
            .map(|r| {
                let mut body: Value = serde_json::from_slice(&r.body).unwrap();
                body["ownerPid"] = json!("<pid>");
                json!({"action": r.url.rsplit('/').next(), "url": r.url, "token": token_mark(r, token), "contentType": "application/json", "body": body})
            })
            .collect();
        asked.dedup();
        assert_eq!(Value::from(asked), case["requests"], "{name}");
    }
}

/// Where the engine is, whose lock it is and which model a choice names.
#[test]
fn the_engines_port_lock_and_tags_match_the_frozen_answers() {
    let fx = fixture();
    for case in fx["ports"].as_array().unwrap() {
        let env = env_of(&case["env"]);
        assert_eq!((json!(engine::port(&env)), json!(engine::base_url(&env))), (case["port"].clone(), case["baseUrl"].clone()), "{case}");
    }
    for case in fx["locks"].as_array().unwrap() {
        let token = case["raw"].as_str().and_then(engine::parse_lock).map(|lock| lock.token);
        assert_eq!(json!(token), case["token"], "{}", case["name"]);
    }
    let lock = engine::parse_lock(&fx["health"]["lock"].to_string()).unwrap();
    for case in fx["health"]["cases"].as_array().unwrap() {
        assert_eq!(engine::health_identity_matches(&lock, &case["health"]), case["matches"].as_bool().unwrap(), "{}", case["name"]);
    }
    for case in fx["tags"].as_array().unwrap() {
        let selected = case["selected"].as_str().unwrap();
        assert_eq!(json!(engine::served_model_tag(selected, true)), case["claude"], "{selected}");
        assert_eq!(json!(engine::served_model_tag(selected, false)), case["codex"], "{selected}");
    }
}

/// A Projects operation tried again names the round it already asked for; any
/// other run, or a marker nobody vouches for, draws a fresh one.
#[test]
fn a_projects_operation_keeps_one_round_id_only_when_its_owner_vouches_for_it() {
    use engine::projects::{acquisition_id, Verifier};
    let marker = json!({"v": 1, "operationId": "operation-1", "effectId": "e", "assignmentId": "a", "assignmentRevision": 1, "controllerTerm": 1,
        "recipientGeneration": 1, "planHash": "a".repeat(64), "tenantId": "t", "principalId": "p", "projectId": "project", "sourceRunId": "source",
        "targetSnapshotRef": "snapshot", "threadId": "thread"});
    let input = json!({"projectsInput": marker});
    let vouches: Verifier = Arc::new(|run, _, _| run == "run-1" || run == "run-2");
    let first = acquisition_id(Some("run-1"), &input, Some(&vouches)).unwrap();
    assert_eq!(first, "5647ab60-5805-d1ce-383f-cab5e3e3ce47");
    assert!(engine::is_uuid(&first));
    assert_eq!(acquisition_id(Some("run-1"), &input, Some(&vouches)).as_deref(), Some(first.as_str()));
    assert_ne!(acquisition_id(Some("run-2"), &input, Some(&vouches)).unwrap(), first);
    assert_eq!(acquisition_id(Some("run-3"), &input, Some(&vouches)), None);
    assert_eq!(acquisition_id(Some("run-1"), &input, None), None);
    let mut extra = input.clone();
    extra["projectsInput"]["more"] = json!(1);
    assert_eq!(acquisition_id(Some("run-1"), &extra, Some(&vouches)), None);
}

/// Stop and the engine's round: before it is asked nothing is asked, and a
/// round granted too late is given back, never used.
#[test]
fn a_stopped_run_never_keeps_an_engine_round() {
    use engine::{AcquireRequest, Claim, RoundTransport};
    #[derive(Default)]
    struct Stopping {
        stopped: std::sync::atomic::AtomicBool,
        calls: Mutex<Vec<Value>>,
    }
    impl RoundTransport for Stopping {
        fn acquire(&self, request: &AcquireRequest<'_>) -> Result<Claim, String> {
            self.calls.lock().unwrap().push(json!(["acquire", request.model_tag, request.acquisition_id]));
            // The person presses Stop while the engine works on its answer.
            self.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(Claim { token: "late-known-token".into(), binding: request.binding.clone() })
        }
        fn release(&self, acquisition_id: &str, token: Option<&str>) -> Result<(), String> {
            self.calls.lock().unwrap().push(json!(["release", acquisition_id, token]));
            Ok(())
        }
    }
    let binding = loaded_binding(&fixture());
    let id = "12345678-1234-5678-9234-123456789abc";
    let asked = |stopped: bool, model: &str, id: &str| {
        let transport = Arc::new(Stopping::default());
        transport.stopped.store(stopped, std::sync::atomic::Ordering::SeqCst);
        let seen = transport.clone();
        let outcome = engine::retain(transport.clone(), model, "round", &binding, id, &|| seen.stopped.load(std::sync::atomic::Ordering::SeqCst));
        let code = outcome.err().expect("no round is held").0;
        let calls = Value::from(transport.calls.lock().unwrap().clone());
        (code, calls)
    };
    assert_eq!(asked(true, "qwen-test", id), ("local_round_lease_cancelled".into(), json!([])));
    assert_eq!(
        asked(false, "qwen-test", id),
        ("local_round_lease_cancelled".into(), json!([["acquire", "qwen-test", id], ["release", id, "late-known-token"]]))
    );
    // A round without a model or with an id the engine could not tell apart is not asked for.
    assert_eq!(asked(false, "  ", id), ("local_round_lease_identity_required".into(), json!([])));
    assert_eq!(asked(false, "qwen-test", "model-supplied-operation"), ("local_round_lease_identity_required".into(), json!([])));
    let fresh = (engine::new_acquisition_id(), engine::new_acquisition_id());
    assert!(engine::is_uuid(&fresh.0) && fresh.0 != fresh.1);
}
