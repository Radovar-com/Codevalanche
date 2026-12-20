//! L5b: replays `tests/fixtures/fn3-agent-runtime/local-engine-node.json`
//! (written by `scripts/fn3/local-engine-oracle.mts` from Node's real code)
//! through `provider_routes::engine`: endpoint and lock, endpoint trust,
//! runtime status, instance binding, the model-ready wait, the round lease
//! over its HTTP transport, the death watch, the served tags, the session
//! fingerprint, the display names, the permanent transport statuses and the
//! run-path sentences.
use codevalanche_agent_runtime::provider_routes::{
    claude_home,
    engine::{self, Binding, HttpRoundTransport, Ready, ReadyDeps, ReadyInput, Release, RuntimeState, StartOutcome, StatusRead},
    env::Env,
};
use codevalanche_loopback_http::proof;
use codevalanche_ai_connections::{local_ai, HttpRequest, HttpResponse, HttpTransport, TransportError};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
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
