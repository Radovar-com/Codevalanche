//! Several PCs, part 1 (18 Dec 2026), end to end over real TLS on 127.0.0.1:
//! a PC pairs with the one-line pairing key's code, waits for approval (every
//! signed route answers `403 device_pending_approval` and reaches nothing),
//! is allowed on this PC, then reaches EXACTLY what a phone reaches; Refuse
//! and revoke end its access; each kind follows its own switch.
#[path = "listener_support/mod.rs"]
mod listener_support;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use codevalanche_phone_bridge::compose::{EngineFactory, MemoryAuditChain, PhoneBridgeComponents, PhoneBridgeOptions};
use codevalanche_phone_bridge::listener::{BridgeRuntime, StartContext};
use codevalanche_phone_bridge::pairing::{
    build_signature_payload, parse_pairing_envelope, parse_pairing_key, pc_match_number, sign_request, DeviceKindGate, DeviceKinds,
};
use codevalanche_phone_bridge::policy::dispatch::{BoxFuture, Engine, EngineError, EngineRequest, EngineResponse};
use codevalanche_phone_bridge::policy::{list_routes, resolve_route, RouteAuth};
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::rt::TokioIo;
use listener_support::{client_tls_config, lan_interfaces, mint, reserve_port, shell_validators};
use rustls::pki_types::ServerName;
use serde_json::{json, Value};

/// Answers every upstream call `200 {"ok":true}` and records it.
#[derive(Default)]
struct RecordingEngine {
    calls: Mutex<Vec<(String, String)>>,
}

struct SharedEngine(Arc<RecordingEngine>);

impl Engine for SharedEngine {
    fn call(&self, request: EngineRequest) -> BoxFuture<'static, Result<EngineResponse, EngineError>> {
        let engine = Arc::clone(&self.0);
        Box::pin(async move {
            engine.calls.lock().unwrap().push((request.method.to_owned(), request.path.clone()));
            Ok(EngineResponse {
                status: 200,
                content_type: Some("application/json".into()),
                body: Bytes::from(json!({ "ok": true, "runs": [], "events": [] }).to_string()),
                command_replayed: false,
            })
        })
    }
}

struct Factory(Arc<RecordingEngine>);

impl EngineFactory for Factory {
    fn engine(&self, _context: &StartContext) -> Result<Arc<dyn Engine>, &'static str> {
        Ok(Arc::new(SharedEngine(Arc::clone(&self.0))))
    }
}

/// The two switches, flippable while the bridge runs.
struct Switches {
    phones: AtomicBool,
    pcs: AtomicBool,
}

impl DeviceKindGate for Switches {
    fn kinds(&self) -> DeviceKinds {
        DeviceKinds { phones: self.phones.load(Ordering::SeqCst), pcs: self.pcs.load(Ordering::SeqCst) }
    }
}

struct Reply {
    status: u16,
    text: String,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap_or(Value::Null)
    }
    fn error(&self) -> Value {
        self.json()["error"].clone()
    }
}

async fn exchange(port: u16, request: Request<Full<Bytes>>) -> Reply {
    let stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let connector = tokio_rustls::TlsConnector::from(client_tls_config());
    let stream = connector.connect(ServerName::try_from("codevalanche-bridge").unwrap(), stream).await.unwrap();
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(connection);
    let response = sender.send_request(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = response.into_body().collect().await.map(|body| body.to_bytes()).unwrap_or_default();
    Reply { status, text: String::from_utf8_lossy(&bytes).into_owned() }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

fn unsigned(method: &str, path: &str, body: &str) -> Request<Full<Bytes>> {
    Request::builder()
        .method(method)
        .uri(path)
        .header("host", "bridge")
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(body.to_owned())))
        .unwrap()
}

struct Device {
    port: u16,
    device_id: String,
    secret: String,
}

impl Device {
    fn signed(&self, method: &str, path: &str, body: &str) -> Request<Full<Bytes>> {
        self.signed_at(method, path, body, &now_ms().to_string())
    }
    /// The same signed request, byte for byte, for a replay.
    fn signed_at(&self, method: &str, path: &str, body: &str, timestamp: &str) -> Request<Full<Bytes>> {
        let timestamp = timestamp.to_owned();
        let signature = sign_request(&self.secret, &build_signature_payload(method, path, &timestamp, Some(body)));
        let mut request = unsigned(method, path, body);
        let headers = request.headers_mut();
        headers.insert("x-codevalanche-device-id", self.device_id.parse().unwrap());
        headers.insert("x-codevalanche-device-timestamp", timestamp.parse().unwrap());
        headers.insert("x-codevalanche-device-signature", signature.parse().unwrap());
        request
    }
    async fn send(&self, method: &str, path: &str, body: &str) -> Reply {
        exchange(self.port, self.signed(method, path, body)).await
    }
}

const SCOPE: &str = "workspaceRoot=C%3A%2Fws&modelId=codex%3Am&harnessId=codex&connectionId=account";

/// One request per signed route of the closed table (checked below to cover
/// every one), plus requests that are NOT routes: unknown paths, the shell's
/// own API, the browser catalog, the bridge-local audit and push-token routes.
fn probes() -> Vec<(&'static str, String, String)> {
    let run = "run_pc_1";
    let ws = "cws_1";
    let conv = "conv_1";
    vec![
        ("GET", format!("/companion/permissions?{SCOPE}"), String::new()),
        ("GET", format!("/companion/permissions/harness-mode?{SCOPE}"), String::new()),
        ("POST", "/companion/admissions/receipt".into(), json!({ "admissionKey": "adm_1" }).to_string()),
        ("POST", "/companion/voice/transcribe".into(), json!({}).to_string()),
        ("POST", format!("/companion/runs/{run}/steer"), json!({ "prompt": "go" }).to_string()),
        ("GET", "/mirror/runs".into(), String::new()),
        ("GET", format!("/mirror/runs/{run}/events/detail?pageVersion=1&seq=4&offset=0&journalLogId=journal_1"), String::new()),
        // A stream: answered before it opens while waiting; parity is the
        // revoke check below (an open stream never "answers").
        ("GET", format!("/mirror/runs/{run}/stream"), String::new()),
        ("GET", format!("/mirror/runs/{run}/events"), String::new()),
        ("GET", format!("/mirror/attachments/{ws}/att_1"), String::new()),
        ("GET", "/companion/options".into(), String::new()),
        ("GET", "/companion/models".into(), String::new()),
        ("GET", "/companion/host-load".into(), String::new()),
        ("POST", "/companion/runs".into(), json!({ "workspaceRoot": "C:/ws", "prompt": "hi", "modelId": "m" }).to_string()),
        ("POST", "/companion/attachments".into(), json!({}).to_string()),
        ("POST", format!("/companion/runs/{run}/cancel"), json!({}).to_string()),
        ("POST", format!("/companion/runs/{run}/question"), json!({}).to_string()),
        ("POST", format!("/companion/runs/{run}/recover"), json!({}).to_string()),
        ("POST", format!("/companion/runs/{run}/approvals/allow-once"), json!({}).to_string()),
        ("GET", format!("/companion/workspaces/{ws}/prompt-queue?conversationId={conv}"), String::new()),
        ("POST", format!("/companion/workspaces/{ws}/prompt-queue/intents"), json!({}).to_string()),
        ("POST", format!("/companion/workspaces/{ws}/queued-steer"), json!({}).to_string()),
        ("GET", format!("/companion/workspaces/{ws}/conversations/{conv}/goals"), String::new()),
        ("POST", format!("/companion/workspaces/{ws}/conversations/{conv}/goals/actions"), json!({}).to_string()),
        ("POST", format!("/companion/workspaces/{ws}/conversations/{conv}/update"), json!({}).to_string()),
        ("POST", format!("/companion/workspaces/{ws}/conversations/{conv}/delete"), json!({}).to_string()),
        ("POST", format!("/companion/runs/{run}/permission-mode"), json!({}).to_string()),
        ("GET", "/companion/archive/conversations?limit=20&cursor=abc".into(), String::new()),
        ("GET", "/companion/harness-commands?workspaceRoot=C%3A%2Fws&driverId=codex&harnessId=codex&connectionId=acct".into(), String::new()),
        ("POST", "/companion/harness-commands/expand".into(), json!({}).to_string()),
        // Not routes: a PC gets nothing a phone does not.
        ("GET", "/mirror/nowhere".into(), String::new()),
        ("GET", "/api/codevalanche-desktop/settings".into(), String::new()),
        ("POST", "/api/codevalanche-desktop/terminal/exec".into(), json!({ "command": "dir" }).to_string()),
        ("GET", "/companion/browser/conversations".into(), String::new()),
        ("GET", "/mirror/audit?limit=5".into(), String::new()),
        ("POST", "/notifications/push-token".into(), json!({ "action": "register", "platform": "web", "token": "x" }).to_string()),
    ]
}

const SELF_REVOKE: &str = "/companion/devices/self/revoke";

#[test]
fn the_probes_cover_every_signed_route_of_the_closed_table() {
    let mut covered: Vec<&str> = probes()
        .iter()
        .filter_map(|(method, path, _)| resolve_route(method, path).ok().map(|decision| decision.route.id))
        .collect();
    // The last probe ends its own pairing and therefore runs separately.
    covered.push(resolve_route("POST", SELF_REVOKE).unwrap().route.id);
    covered.sort_unstable();
    covered.dedup();
    let mut signed: Vec<&str> = list_routes().into_iter().filter(|route| route.auth == RouteAuth::DeviceSignature).map(|route| route.id).collect();
    signed.sort_unstable();
    assert_eq!(covered, signed, "add a probe for each new signed route");
}

async fn start_bridge(root: &std::path::Path, engine: Arc<RecordingEngine>, switches: Arc<Switches>, audit: Arc<MemoryAuditChain>) -> (Arc<BridgeRuntime>, u16) {
    let mut options = PhoneBridgeOptions::new(Arc::new(Factory(engine)));
    options.host_name = "Acasa".into();
    options.audit = Some(audit);
    options.device_kinds = switches;
    options.dispatch.timing.poll_interval = Duration::from_secs(10);
    let runtime = Arc::new(BridgeRuntime::new(Arc::new(PhoneBridgeComponents::new(options)), lan_interfaces()).loopback_only());
    let minted = mint(root);
    let port = reserve_port();
    let registry = root.join("profile").join("mobile-bridge").join("devices.json");
    let state = runtime
        .start(json!({
            "target": "http://127.0.0.1:9",
            "launchToken": "launch",
            "registryPath": registry.to_string_lossy(),
            "port": port,
            "tls": minted.material,
        }))
        .await;
    assert_eq!(state["status"], "ready", "{state}");
    assert_eq!(state["boundHost"], "127.0.0.1");
    (runtime, port)
}

fn switches(phones: bool, pcs: bool) -> Arc<Switches> {
    Arc::new(Switches { phones: AtomicBool::new(phones), pcs: AtomicBool::new(pcs) })
}

/// Pair over `/pair`; the code comes from the pairing key when one is offered.
async fn pair(runtime: &BridgeRuntime, port: u16, kind: &str) -> (Device, Value) {
    let opened = runtime.open_pairing().await;
    assert!(shell_validators::pairing_ok(opened.as_object().unwrap()), "the shell refuses {opened}");
    assert_eq!(opened["ok"], true, "{opened}");
    let nonce = match opened.get("pairingKey").and_then(Value::as_str) {
        Some(key) => parse_pairing_key(key, now_ms()).unwrap().nonce,
        None => parse_pairing_envelope(opened["qrPayload"].as_str().unwrap(), now_ms()).unwrap().nonce,
    };
    let body = json!({ "nonce": nonce, "name": format!("a {kind}"), "deviceKind": kind }).to_string();
    let paired = exchange(port, unsigned("POST", "/pair", &body)).await;
    assert_eq!(paired.status, 200, "{}", paired.text);
    let reply = paired.json();
    (Device { port, device_id: reply["deviceId"].as_str().unwrap().into(), secret: reply["deviceSecret"].as_str().unwrap().into() }, reply)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_waiting_pc_reaches_nothing_until_allowed_and_then_exactly_what_a_phone_reaches() {
    let root = tempfile::tempdir().unwrap();
    let engine = Arc::new(RecordingEngine::default());
    let audit = Arc::new(MemoryAuditChain::default());
    let (runtime, port) = start_bridge(root.path(), Arc::clone(&engine), switches(true, true), Arc::clone(&audit)).await;

    // The pairing key is the QR's envelope, as one line.
    let opened = runtime.open_pairing().await;
    assert!(shell_validators::pairing_ok(opened.as_object().unwrap()), "the shell refuses {opened}");
    let key = opened["pairingKey"].as_str().expect("a key while PCs may pair");
    assert_eq!(
        parse_pairing_key(key, now_ms()).unwrap(),
        parse_pairing_envelope(opened["qrPayload"].as_str().unwrap(), now_ms()).unwrap()
    );

    let (pc, reply) = pair(&runtime, port, "pc").await;
    assert_eq!(reply["approval"], "pending");
    assert_eq!(reply["host"], "Acasa");
    let listed = runtime.list_devices();
    assert_eq!(listed["devices"][0]["approval"], "pending", "{listed}");
    assert_eq!(listed["devices"][0]["matchNumber"], json!(pc_match_number(&pc.device_id, &pc.secret)), "both PCs show the same number");

    // Waiting: every signed request, route or not, is one clear 403 and the
    // desktop is never called.
    for (method, path, body) in probes() {
        let answer = pc.send(method, &path, &body).await;
        assert_eq!((answer.status, answer.error()), (403, json!("device_pending_approval")), "{method} {path}: {}", answer.text);
    }
    assert!(engine.calls.lock().unwrap().is_empty(), "a waiting PC reached the desktop");
    // Unsigned or forged still learn nothing more than before.
    assert_eq!(exchange(port, unsigned("GET", "/mirror/runs", "")).await.status, 401);
    let forged = Device { port, device_id: pc.device_id.clone(), secret: "0".repeat(64) };
    assert_eq!(forged.send("GET", "/mirror/runs", "").await.status, 401);

    // Allow on this PC.
    assert_eq!(runtime.approve_device(Some(&json!(pc.device_id))).await, json!({ "ok": true }));
    assert!(runtime.list_devices()["devices"][0].get("matchNumber").is_none());
    let outcomes: Vec<Value> = audit.entries().iter().map(|entry| entry["outcome"].clone()).collect();
    assert_eq!(outcomes, vec![json!("device_paired"), json!("device_approved")]);

    // Route parity: an approved PC and a phone get the same answers and make
    // the same upstream calls, request for request.
    let (phone, phone_reply) = pair(&runtime, port, "phone").await;
    assert!(phone_reply.get("approval").is_none(), "{phone_reply}");
    for (method, path, body) in probes().into_iter().filter(|(_, path, _)| !path.ends_with("/stream")) {
        engine.calls.lock().unwrap().clear();
        let as_phone = phone.send(method, &path, &body).await;
        let phone_calls = std::mem::take(&mut *engine.calls.lock().unwrap());
        let as_pc = pc.send(method, &path, &body).await;
        let pc_calls = std::mem::take(&mut *engine.calls.lock().unwrap());
        assert_eq!(as_pc.status, as_phone.status, "{method} {path}: pc {} / phone {}", as_pc.text, as_phone.text);
        assert_eq!(pc_calls, phone_calls, "{method} {path}");
        if !path.starts_with("/mirror/audit") {
            assert_eq!(as_pc.json(), as_phone.json(), "{method} {path}");
        }
        assert!(
            !matches!(as_pc.error().as_str(), Some("device_pending_approval" | "device_kind_disabled")),
            "{method} {path}: an allowed PC was refused: {}",
            as_pc.text
        );
    }

    // Revoke works like a phone's: a held stream ends, then 401.
    let held = pc.signed("GET", "/mirror/runs/run_pc_1/stream", "");
    let stream = tokio::spawn(exchange(port, held));
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!stream.is_finished(), "the stream must be open before the revoke");
    let revoked = runtime.revoke_device(Some(&json!(pc.device_id))).await;
    assert_eq!(revoked["ok"], true, "{revoked}");
    assert!(tokio::time::timeout(Duration::from_secs(2), stream).await.is_ok(), "the revoked PC's stream stayed open");
    assert_eq!(pc.send("GET", "/mirror/runs", "").await.status, 401);
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refuse_removes_a_waiting_pc_and_it_then_hears_401() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, port) =
        start_bridge(root.path(), Arc::new(RecordingEngine::default()), switches(true, true), Arc::new(MemoryAuditChain::default())).await;
    let (pc, _) = pair(&runtime, port, "pc").await;
    assert_eq!(pc.send("GET", "/companion/options", "").await.status, 403);
    let refused = runtime.revoke_device(Some(&json!(pc.device_id))).await;
    assert_eq!(refused["ok"], true, "{refused}");
    assert_eq!(runtime.list_devices()["devices"], json!([]));
    let after = pc.send("GET", "/companion/options", "").await;
    assert_eq!((after.status, after.error()), (401, json!("unauthorized")));
    assert_eq!(runtime.approve_device(Some(&json!(pc.device_id))).await, json!({ "ok": false, "error": "device_not_found" }));
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_kind_follows_its_own_switch_and_nothing_is_forgotten() {
    let root = tempfile::tempdir().unwrap();
    let engine = Arc::new(RecordingEngine::default());
    let gate = switches(true, false);
    let (runtime, port) = start_bridge(root.path(), Arc::clone(&engine), Arc::clone(&gate), Arc::new(MemoryAuditChain::default())).await;

    // PCs off (the build default): no key, and a PC cannot pair.
    let opened = runtime.open_pairing().await;
    assert!(shell_validators::pairing_ok(opened.as_object().unwrap()), "the shell refuses {opened}");
    assert!(opened.get("pairingKey").is_none(), "{opened}");
    let nonce = parse_pairing_envelope(opened["qrPayload"].as_str().unwrap(), now_ms()).unwrap().nonce;
    let body = json!({ "nonce": nonce, "deviceKind": "pc" }).to_string();
    let refused = exchange(port, unsigned("POST", "/pair", &body)).await;
    assert_eq!((refused.status, refused.error()), (403, json!("device_kind_disabled")));
    let phone_body = json!({ "nonce": nonce, "deviceKind": "phone" }).to_string();
    let phone = exchange(port, unsigned("POST", "/pair", &phone_body)).await;
    assert_eq!(phone.status, 200, "the window stayed open for a phone: {}", phone.text);
    let phone = Device { port, device_id: phone.json()["deviceId"].as_str().unwrap().into(), secret: phone.json()["deviceSecret"].as_str().unwrap().into() };

    // PCs on: an allowed PC works; PCs off again: it pauses, not unpaired.
    gate.pcs.store(true, Ordering::SeqCst);
    let (pc, _) = pair(&runtime, port, "pc").await;
    assert_eq!(runtime.approve_device(Some(&json!(pc.device_id))).await["ok"], true);
    assert_eq!(pc.send("GET", "/companion/options", "").await.status, 200);
    gate.pcs.store(false, Ordering::SeqCst);
    let paused = pc.send("GET", "/companion/options", "").await;
    assert_eq!((paused.status, paused.error()), (403, json!("device_kind_disabled")));
    assert_eq!(phone.send("GET", "/companion/options", "").await.status, 200, "phones do not follow the PC switch");
    gate.pcs.store(true, Ordering::SeqCst);
    assert_eq!(pc.send("GET", "/companion/options", "").await.status, 200);

    // Phone access off with the listener up: phones pause, PCs keep working.
    gate.phones.store(false, Ordering::SeqCst);
    let paused = phone.send("GET", "/companion/options", "").await;
    assert_eq!((paused.status, paused.error()), (403, json!("device_kind_disabled")));
    assert_eq!(pc.send("GET", "/companion/options", "").await.status, 200);
    let opened = runtime.open_pairing().await;
    assert!(shell_validators::pairing_ok(opened.as_object().unwrap()), "the shell refuses {opened}");
    let nonce = parse_pairing_key(opened["pairingKey"].as_str().unwrap(), now_ms()).unwrap().nonce;
    let body = json!({ "nonce": nonce, "deviceKind": "phone" }).to_string();
    assert_eq!(exchange(port, unsigned("POST", "/pair", &body)).await.status, 403);
    assert_eq!(runtime.list_devices()["devices"].as_array().unwrap().len(), 2, "nothing was forgotten");
    runtime.stop().await;
}

/// "Several PCs" on with the phone companion off (the app's catalog now opens
/// for either switch): a paired phone still reaches no route at all, the
/// catalog included, and none of its requests reaches the engine; a paired PC
/// reads the catalog.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn with_phones_off_and_pcs_on_a_phone_reaches_no_catalog_or_other_route_while_a_pc_does() {
    let root = tempfile::tempdir().unwrap();
    let engine = Arc::new(RecordingEngine::default());
    let gate = switches(true, true);
    let (runtime, port) = start_bridge(root.path(), Arc::clone(&engine), Arc::clone(&gate), Arc::new(MemoryAuditChain::default())).await;
    let (phone, _) = pair(&runtime, port, "phone").await;
    let (pc, _) = pair(&runtime, port, "pc").await;
    assert_eq!(runtime.approve_device(Some(&json!(pc.device_id))).await["ok"], true);
    gate.phones.store(false, Ordering::SeqCst);

    let before = engine.calls.lock().unwrap().len();
    for (method, path, body) in probes() {
        let reply = phone.send(method, &path, &body).await;
        assert_eq!((reply.status, reply.error()), (403, json!("device_kind_disabled")), "{method} {path}: {}", reply.text);
    }
    assert_eq!(engine.calls.lock().unwrap().len(), before, "no phone request reached the engine");

    for path in ["/companion/options", "/companion/models", "/mirror/runs"] {
        assert_eq!(pc.send("GET", path, "").await.status, 200, "{path}");
    }
    assert!(engine.calls.lock().unwrap().len() >= before + 3, "the PC's reads reached the engine");
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_device_removes_itself_with_its_own_signature_exactly_like_the_owners_revoke() {
    let root = tempfile::tempdir().unwrap();
    let audit = Arc::new(MemoryAuditChain::default());
    let (runtime, port) =
        start_bridge(root.path(), Arc::new(RecordingEngine::default()), switches(true, true), Arc::clone(&audit)).await;
    const PATH: &str = SELF_REVOKE;

    // A still-waiting PC may say goodbye; nothing else of its is reachable.
    let (waiting, _) = pair(&runtime, port, "pc").await;
    let (phone, _) = pair(&runtime, port, "phone").await;
    let forged = Device { port, device_id: phone.device_id.clone(), secret: "0".repeat(64) };
    assert_eq!(forged.send("POST", PATH, "").await.status, 401, "only the device's own secret removes it");
    let timestamp = now_ms().to_string();
    let bye = exchange(port, waiting.signed_at("POST", PATH, "", &timestamp)).await;
    assert_eq!((bye.status, bye.json()), (200, json!({ "ok": true, "revoked": true })));
    let replayed = exchange(port, waiting.signed_at("POST", PATH, "", &timestamp)).await;
    assert!(matches!(replayed.status, 409 | 401), "a replayed signature never acts twice: {}", replayed.text);
    if replayed.status == 409 {
        assert_eq!(replayed.error(), json!("signature_already_used"));
    }

    assert_eq!(phone.send("POST", PATH, "").await.status, 403);
    assert_eq!(waiting.send("POST", PATH, "").await.status, 401);
    let (active, _) = pair(&runtime, port, "pc").await;
    assert_eq!(runtime.approve_device(Some(&json!(active.device_id))).await["ok"], true);
    assert_eq!(active.send("POST", PATH, "non-empty").await.status, 400);
    let held = active.signed("GET", "/mirror/runs/run_pc_1/stream", "");
    let stream = tokio::spawn(exchange(port, held));
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!stream.is_finished(), "the stream must be open before the revoke");
    let bye = active.send("POST", PATH, "").await;
    assert_eq!(bye.status, 200, "{}", bye.text);
    assert!(tokio::time::timeout(Duration::from_secs(2), stream).await.is_ok(), "the stream stayed open");
    assert_eq!(runtime.list_devices()["devices"].as_array().unwrap().len(), 1);
    assert_eq!(runtime.list_devices()["devices"][0]["deviceId"], phone.device_id);
    assert_eq!(active.send("GET", "/mirror/runs", "").await.status, 401);
    assert_eq!(active.send("POST", PATH, "").await.status, 401);

    // The owner's audit entry, marked bySelf.
    let removed: Vec<Value> = audit.entries().into_iter().filter(|entry| entry["outcome"] == "device_revoked").collect();
    assert_eq!(removed.len(), 2, "{removed:?}");
    for entry in &removed {
        assert_eq!((entry["routeId"].clone(), entry["decision"].clone()), (json!("device-management"), json!("bySelf")), "{entry}");
    }
    runtime.stop().await;
}
