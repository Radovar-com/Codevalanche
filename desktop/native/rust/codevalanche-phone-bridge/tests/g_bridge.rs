//! Part g: the whole Rust bridge, end to end, over real TLS on 127.0.0.1.
//!
//! A phone pairs through `POST /pair` with the code the owner sees, signs a
//! read, starts a run with a signed write, follows its events, has a replay
//! of that write refused (409), and after the owner revokes it every signed
//! request is a 401, and a stream it still held ends at once.
#[path = "listener_support/mod.rs"]
mod listener_support;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use codevalanche_phone_bridge::compose::{EngineFactory, MemoryAuditChain, PhoneBridgeComponents, PhoneBridgeOptions};
use codevalanche_phone_bridge::listener::{BridgeRuntime, StartContext};
use codevalanche_phone_bridge::pairing::{build_signature_payload, sign_request};
use codevalanche_phone_bridge::policy::dispatch::{BoxFuture, Engine, EngineError, EngineRequest, EngineResponse, COMMAND_ID_HEADER, COMMAND_SCOPE_HEADER};
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::rt::TokioIo;
use listener_support::{client_tls_config, lan_interfaces, mint, reserve_port, shell_validators};
use rustls::pki_types::ServerName;
use serde_json::{json, Value};

// ── a fake engine: one run, three events ────────────────────────────────────

#[derive(Default)]
struct FakeEngine {
    runs_created: AtomicUsize,
    calls: Mutex<Vec<(String, String)>>,
    /// Every POST's command headers: (path, id, scope).
    commands: Mutex<Vec<(String, Option<String>, Option<String>)>>,
    /// The engine's command receipts (scope + id → answer).
    receipts: Mutex<std::collections::HashMap<String, (u16, String)>>,
}

const RUN_ID: &str = "run_g_1";

fn answer(status: u16, body: Value) -> Result<EngineResponse, EngineError> {
    Ok(EngineResponse { status, content_type: Some("application/json".into()), body: Bytes::from(body.to_string()), command_replayed: false })
}

impl FakeEngine {
    fn events(&self) -> Value {
        let started = self.runs_created.load(Ordering::SeqCst) > 0;
        let events: Vec<Value> = if started {
            ["run.started", "tool.resolved", "run.finished"]
                .iter()
                .enumerate()
                .map(|(index, kind)| json!({ "v": 1, "runId": RUN_ID, "seq": index + 1, "ts": "2026-12-17T10:00:00.000Z", "kind": kind, "payload": {} }))
                .collect()
        } else {
            Vec::new()
        };
        json!({ "ok": true, "events": events })
    }
}

struct SharedEngine(Arc<FakeEngine>);

impl Engine for SharedEngine {
    fn call(&self, request: EngineRequest) -> BoxFuture<'static, Result<EngineResponse, EngineError>> {
        let engine = Arc::clone(&self.0);
        Box::pin(async move {
            engine.calls.lock().unwrap().push((request.method.to_owned(), request.path.clone()));
            let header = |name: &str| request.headers.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone());
            let command = header(COMMAND_ID_HEADER).map(|id| format!("{}\u{0}{id}", header(COMMAND_SCOPE_HEADER).unwrap_or_default()));
            if request.method == "POST" {
                engine.commands.lock().unwrap().push((request.path.clone(), header(COMMAND_ID_HEADER), header(COMMAND_SCOPE_HEADER)));
            }
            if let Some((status, text)) = command.as_ref().and_then(|key| engine.receipts.lock().unwrap().get(key).cloned()) {
                return Ok(EngineResponse { status, content_type: Some("application/json".into()), body: Bytes::from(text), command_replayed: true });
            }
            let answered = engine.answer(&request);
            if let (Some(key), Ok(response)) = (command, &answered) {
                engine.receipts.lock().unwrap().insert(key, (response.status, String::from_utf8_lossy(&response.body).into_owned()));
            }
            answered
        })
    }
}

impl FakeEngine {
    fn answer(&self, request: &EngineRequest) -> Result<EngineResponse, EngineError> {
        let engine = self;
        {
            let base = "/api/codevalanche-desktop/agent/runs";
            let path = request.path.split('?').next().unwrap_or("").to_owned();
            match (request.method, path.as_str()) {
                ("GET", p) if p == base => answer(200, json!({ "ok": true, "runs": [] })),
                ("POST", p) if p == base => {
                    engine.runs_created.fetch_add(1, Ordering::SeqCst);
                    answer(200, json!({ "ok": true, "runId": RUN_ID }))
                }
                ("POST", p) if p == format!("{base}/{RUN_ID}/input") => answer(200, json!({ "ok": true })),
                ("POST", p) if p == format!("{base}/{RUN_ID}/run") => answer(200, json!({ "ok": true, "status": "running" })),
                ("GET", p) if p == format!("{base}/{RUN_ID}/events") => answer(200, engine.events()),
                ("GET", "/api/codevalanche-desktop/host-load") => {
                    answer(200, json!({ "ok": true, "snapshot": { "v": 1, "hostName": "pc", "heaviest": [] } }))
                }
                ("POST", p) if p == format!("{base}/{RUN_ID}/cancel") => answer(200, json!({ "ok": true, "status": "cancelling" })),
                _ => answer(404, json!({ "ok": false, "error": "not_found" })),
            }
        }
    }
}

struct Factory(Arc<FakeEngine>);

impl EngineFactory for Factory {
    fn engine(&self, _context: &StartContext) -> Result<Arc<dyn Engine>, &'static str> {
        Ok(Arc::new(SharedEngine(Arc::clone(&self.0))))
    }
}

// ── a phone over pinned TLS ─────────────────────────────────────────────────

struct Phone {
    port: u16,
    device_id: String,
    secret: String,
}

struct Reply {
    status: u16,
    text: String,
    replayed: bool,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap_or(Value::Null)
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
    let replayed = response.headers().get("x-codevalanche-command-replayed").is_some_and(|value| value == "1");
    let bytes = response.into_body().collect().await.map(|body| body.to_bytes()).unwrap_or_default();
    Reply { status, text: String::from_utf8_lossy(&bytes).into_owned(), replayed }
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

impl Phone {
    fn signed(&self, method: &str, path: &str, body: &str) -> Request<Full<Bytes>> {
        let timestamp = now_ms().to_string();
        let signature = sign_request(&self.secret, &build_signature_payload(method, path, &timestamp, Some(body)));
        let mut request = unsigned(method, path, body);
        let headers = request.headers_mut();
        headers.insert("x-codevalanche-device-id", self.device_id.parse().unwrap());
        headers.insert("x-codevalanche-device-timestamp", timestamp.parse().unwrap());
        headers.insert("x-codevalanche-device-signature", signature.parse().unwrap());
        headers.insert("user-agent", "Codevalanche/1.0 (iPhone; iOS 18.0)".parse().unwrap());
        request
    }
    async fn get(&self, path: &str) -> Reply {
        exchange(self.port, self.signed("GET", path, "")).await
    }
}

async fn start_bridge(root: &std::path::Path, engine: Arc<FakeEngine>, audit: Arc<MemoryAuditChain>) -> (Arc<BridgeRuntime>, u16) {
    start_bridge_with(root, engine, |options| options.audit = Some(audit)).await
}

async fn start_bridge_with(
    root: &std::path::Path,
    engine: Arc<FakeEngine>,
    configure: impl FnOnce(&mut PhoneBridgeOptions),
) -> (Arc<BridgeRuntime>, u16) {
    let mut options = PhoneBridgeOptions::new(Arc::new(Factory(engine)));
    configure(&mut options);
    options.host_name = "probe-desktop".into();
    // Streams re-read rarely, so only the revocation signal can end one fast.
    options.dispatch.timing.poll_interval = Duration::from_secs(10);
    let components = Arc::new(PhoneBridgeComponents::new(options));
    let runtime = Arc::new(BridgeRuntime::new(components, lan_interfaces()).lan_sockets_on_loopback_for_tests());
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
    assert_eq!(state["pairing"], "available", "{state}");
    (runtime, port)
}

async fn pair(runtime: &BridgeRuntime, port: u16) -> Phone {
    let opened = runtime.open_pairing().await;
    assert!(shell_validators::pairing_ok(opened.as_object().unwrap()), "the shell refuses {opened}");
    assert_eq!(opened["ok"], true, "{opened}");
    let code = opened["code"].as_str().unwrap().to_owned();
    let health = exchange(port, unsigned("GET", "/health", "")).await;
    assert_eq!(health.json()["pairingOpen"], true);
    let body = json!({ "code": code, "name": "test phone" }).to_string();
    let paired = exchange(port, unsigned("POST", "/pair", &body)).await;
    assert_eq!(paired.status, 200, "{}", paired.text);
    let reply = paired.json();
    assert_eq!(reply["host"], "probe-desktop");
    Phone { port, device_id: reply["deviceId"].as_str().unwrap().into(), secret: reply["deviceSecret"].as_str().unwrap().into() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_pairs_reads_starts_a_run_follows_it_is_refused_a_replay_and_loses_access_on_revoke() {
    let root = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let audit = Arc::new(MemoryAuditChain::default());
    let (runtime, port) = start_bridge(root.path(), Arc::clone(&engine), Arc::clone(&audit)).await;

    // A code is single use: the window closes once redeemed.
    let phone = pair(&runtime, port).await;
    let spent = exchange(port, unsigned("GET", "/health", "")).await;
    assert_eq!(spent.json()["pairingOpen"], false);
    assert_eq!(runtime.list_devices()["devices"].as_array().unwrap().len(), 1);

    // Unsigned or forged requests learn nothing.
    let unsigned_read = exchange(port, unsigned("GET", "/mirror/runs", "")).await;
    assert_eq!((unsigned_read.status, unsigned_read.json()["error"].clone()), (401, json!("unauthorized")));
    let forged = Phone { port, device_id: phone.device_id.clone(), secret: "0".repeat(64) };
    assert_eq!(forged.get("/mirror/runs").await.status, 401);

    // A signed read.
    let runs = phone.get("/mirror/runs").await;
    assert_eq!(runs.status, 200, "{}", runs.text);
    assert_eq!(runs.json()["runs"], json!([]));

    // A signed write starts a run: create, input, run, as one sequence.
    let workspace = root.path().join("project");
    std::fs::create_dir_all(&workspace).unwrap();
    let start_body = json!({ "workspaceRoot": workspace.to_string_lossy(), "prompt": "hello", "modelId": "echo-model", "admissionKey": "probe_admission_1" }).to_string();
    let write = phone.signed("POST", "/companion/runs", &start_body);
    let replay = phone.signed("POST", "/companion/runs", &start_body);
    // Same timestamp and signature: copy the first request's headers.
    let mut replay = replay;
    *replay.headers_mut() = write.headers().clone();
    let started = exchange(port, write).await;
    assert_eq!(started.status, 200, "{}", started.text);
    assert_eq!(started.json()["runId"], RUN_ID);
    assert_eq!(engine.runs_created.load(Ordering::SeqCst), 1);
    let posted: Vec<String> = engine.calls.lock().unwrap().iter().filter(|(method, _)| method == "POST").map(|(_, path)| path.clone()).collect();
    assert_eq!(
        posted,
        vec![
            "/api/codevalanche-desktop/agent/runs".to_owned(),
            format!("/api/codevalanche-desktop/agent/runs/{RUN_ID}/input"),
            format!("/api/codevalanche-desktop/agent/runs/{RUN_ID}/run"),
        ]
    );

    // Follow the run's events.
    let events = phone.get(&format!("/mirror/runs/{RUN_ID}/events")).await;
    assert_eq!(events.status, 200, "{}", events.text);
    let kinds: Vec<Value> = events.json()["events"].as_array().unwrap().iter().map(|event| event["kind"].clone()).collect();
    assert_eq!(kinds, vec![json!("run.started"), json!("tool.resolved"), json!("run.finished")]);

    // The same signed write again: 409, and no second run.
    let replayed = exchange(port, replay).await;
    assert_eq!((replayed.status, replayed.json()["error"].clone()), (409, json!("signature_already_used")));
    assert_eq!(engine.runs_created.load(Ordering::SeqCst), 1);

    // The audit chain saw the pairing, the write and the refused replay.
    let outcomes: Vec<Value> = audit.entries().iter().map(|entry| entry["outcome"].clone()).collect();
    assert_eq!(outcomes, vec![json!("device_paired"), json!("write_relayed"), json!("replay_refused")]);
    let own = phone.get("/mirror/audit?limit=2").await;
    assert_eq!(own.status, 200, "{}", own.text);
    assert_eq!(own.json()["entries"].as_array().unwrap().len(), 2);
    let read_audit = runtime.read_audit(Some(json!(10))).await;
    assert!(shell_validators::audit_ok(read_audit.as_object().unwrap()), "the shell refuses {read_audit}");
    assert_eq!(read_audit["total"], 3);

    // A stream the phone holds open while it is revoked ends at once.
    let held = phone.signed("GET", &format!("/mirror/runs/{RUN_ID}/stream"), "");
    let stream = tokio::spawn(exchange(port, held));
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!stream.is_finished(), "the stream must still be open before the revoke");
    let revoked = runtime.revoke_device(Some(&json!(phone.device_id))).await;
    assert_eq!(revoked["ok"], true, "{revoked}");
    let ended = tokio::time::timeout(Duration::from_secs(2), stream).await;
    assert!(ended.is_ok(), "the revoked device's stream stayed open");

    // Revoked: every signed request is a 401 now.
    assert_eq!(phone.get("/mirror/runs").await.status, 401);
    let late_write = json!({ "workspaceRoot": workspace.to_string_lossy(), "prompt": "again", "modelId": "echo-model" }).to_string();
    assert_eq!(exchange(port, phone.signed("POST", "/companion/runs", &late_write)).await.status, 401);
    assert_eq!(engine.runs_created.load(Ordering::SeqCst), 1);
    assert_eq!(runtime.list_devices()["devices"], json!([]));

    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_write_past_its_cap_is_413_and_an_unknown_route_is_404_only_after_authentication() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, port) = start_bridge(root.path(), Arc::new(FakeEngine::default()), Arc::new(MemoryAuditChain::default())).await;
    let phone = pair(&runtime, port).await;
    let unknown = phone.get("/mirror/nowhere").await;
    assert_eq!((unknown.status, unknown.json()["error"].clone()), (404, json!("route_not_found")));
    let anonymous = exchange(port, unsigned("GET", "/mirror/nowhere", "")).await;
    assert_eq!(anonymous.status, 401, "an unsigned prober never learns which routes exist");
    let huge = format!("{{\"reason\":\"{}\"}}", "x".repeat(200 * 1024));
    let too_large = exchange(port, phone.signed("POST", &format!("/companion/runs/{RUN_ID}/cancel"), &huge)).await;
    assert_eq!((too_large.status, too_large.json()["error"].clone()), (413, json!("body_too_large")));
    let options = exchange(port, unsigned("OPTIONS", "/mirror/runs", "")).await;
    assert_eq!(options.status, 405);
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_registry_survives_a_restart_and_a_revoke_works_with_phone_access_off() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, port) = start_bridge(root.path(), Arc::new(FakeEngine::default()), Arc::new(MemoryAuditChain::default())).await;
    let phone = pair(&runtime, port).await;
    runtime.stop().await;
    // Phone access off: the registry alone, no listener.
    let registry = root.path().join("profile").join("mobile-bridge").join("devices.json");
    let offline = BridgeRuntime::new(
        Arc::new(PhoneBridgeComponents::new(PhoneBridgeOptions::new(Arc::new(Factory(Arc::new(FakeEngine::default())))))),
        lan_interfaces(),
    )
    .lan_sockets_on_loopback_for_tests();
    let state = offline.open_registry(json!({ "registryPath": registry.to_string_lossy() })).await;
    assert_eq!(state["deviceCount"], 1, "{state}");
    let revoked = offline.revoke_device(Some(&json!(phone.device_id))).await;
    assert_eq!(revoked["ok"], true, "{revoked}");
    assert_eq!(revoked["deviceCount"], 0);
}

// Part d wired: the default audit chain is audit-log.jsonl beside the
// registry, the push-token route writes push-tokens.json, a revoke drops it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_registers_its_push_token_in_the_real_store_and_a_revoke_drops_it() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, port) = start_bridge_with(root.path(), Arc::new(FakeEngine::default()), |_| {}).await;
    let phone = pair(&runtime, port).await;
    let bridge_dir = root.path().join("profile").join("mobile-bridge");

    let invalid = exchange(port, phone.signed("POST", "/notifications/push-token", r#"{"action":"register","platform":"web","token":"x"}"#)).await;
    assert_eq!((invalid.status, invalid.json()["error"].clone()), (400, json!("push_token_body_invalid")), "{}", invalid.text);
    let body = r#"{"action":"register","platform":"ios","token":"ExponentPushToken[abc123]"}"#;
    let registered = exchange(port, phone.signed("POST", "/notifications/push-token", body)).await;
    assert_eq!(registered.status, 200, "{}", registered.text);
    assert_eq!(registered.json(), json!({ "ok": true, "registered": true }));
    let tokens = std::fs::read_to_string(bridge_dir.join("push-tokens.json")).unwrap();
    assert!(tokens.contains(&phone.device_id) && tokens.contains("ExponentPushToken[abc123]"));

    let audit = std::fs::read_to_string(bridge_dir.join("audit-log.jsonl")).unwrap();
    let outcomes: Vec<(String, String)> = audit
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .map(|entry| (entry["outcome"].as_str().unwrap().to_owned(), entry["decision"].as_str().unwrap_or("").to_owned()))
        .collect();
    assert_eq!(
        outcomes,
        vec![
            ("device_paired".to_owned(), String::new()),
            ("write_refused".to_owned(), "push_token_body_invalid".to_owned()),
            ("write_relayed".to_owned(), "register".to_owned()),
        ]
    );
    assert!(!audit.contains("ExponentPushToken"), "the audit names the action, never the token");
    assert_eq!(runtime.read_audit(Some(json!(10))).await["chainValid"], true);

    let revoked = runtime.revoke_device(Some(&json!(phone.device_id))).await;
    assert_eq!(revoked["ok"], true, "{revoked}");
    assert!(!std::fs::read_to_string(bridge_dir.join("push-tokens.json")).unwrap().contains(&phone.device_id));
    runtime.stop().await;
}

// With a relay origin, a first start provisions this desktop's relay room and
// epoch store beside the registry (host.mjs), and LAN pairing does not wait on
// a relay that cannot connect: the QR keeps its plain LAN envelope.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_relay_that_cannot_connect_leaves_lan_pairing_as_it_was() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, port) = start_bridge_with(root.path(), Arc::new(FakeEngine::default()), |options| {
        options.relay_origin = Some("wss://relay.invalid".into());
    })
    .await;
    let bridge_dir = root.path().join("profile").join("mobile-bridge");
    assert!(bridge_dir.join("companion-relay-owner.json").is_file());
    assert!(bridge_dir.join("companion-relay-epochs.sqlite").is_file());
    let opened = runtime.open_pairing().await;
    assert!(shell_validators::pairing_ok(opened.as_object().unwrap()), "the shell refuses {opened}");
    assert_eq!(opened["ok"], true, "{opened}");
    let qr: Value = serde_json::from_str(opened["qrPayload"].as_str().unwrap()).unwrap();
    assert!(qr.get("relay").is_none(), "{qr}");
    assert_eq!(runtime.get_state()["transport"], "lan");
    let phone = exchange(port, unsigned("POST", "/pair", &json!({ "code": opened["code"], "name": "p" }).to_string())).await;
    assert_eq!(phone.status, 200, "{}", phone.text);
    runtime.stop().await;
}

// The Devices screen's "Rename" and "Revoke all others", through the runtime's
// dispatch exactly as the shell calls it. Revoke-all is one durable write with
// the immediacy of a single revoke: every held stream ends, every signed
// request is refused, push tokens go, and each device's relay key is retired.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rename_and_revoke_all_through_dispatch_end_every_stream_push_token_and_relay_key() {
    use codevalanche_phone_bridge::relay::binding::relay_epochs_path;
    use codevalanche_phone_bridge::relay::owner::read_companion_relay_owner_config;
    use codevalanche_phone_bridge::relay::stores::{EpochDevice, RelayEpochs};

    let root = tempfile::tempdir().unwrap();
    let (runtime, port) = start_bridge_with(root.path(), Arc::new(FakeEngine::default()), |options| {
        options.relay_origin = Some("wss://relay.invalid".into());
    })
    .await;
    let first = pair(&runtime, port).await;
    let second = pair(&runtime, port).await;
    let bridge_dir = root.path().join("profile").join("mobile-bridge");
    let registry = bridge_dir.join("devices.json");

    // Rename: the owner's words, durable, refusals closed.
    let renamed = runtime.dispatch("renameDevice", json!({ "deviceId": first.device_id, "name": "Kitchen iPad" })).await;
    assert_eq!(renamed, json!({ "ok": true, "name": "Kitchen iPad" }));
    let names: Vec<Value> = runtime.list_devices()["devices"].as_array().unwrap().iter().map(|device| device["name"].clone()).collect();
    assert!(names.contains(&json!("Kitchen iPad")), "{names:?}");
    assert!(std::fs::read_to_string(&registry).unwrap().contains("Kitchen iPad"), "the rename was not written to disk");
    assert_eq!(runtime.dispatch("renameDevice", json!({ "deviceId": "nope", "name": "x" })).await, json!({ "ok": false, "error": "device_id_invalid" }));
    assert_eq!(
        runtime.dispatch("renameDevice", json!({ "deviceId": "dev_0000000000000000", "name": "x" })).await,
        json!({ "ok": false, "error": "device_not_found" })
    );
    assert_eq!(runtime.dispatch("renameDevice", json!({ "deviceId": first.device_id, "name": " " })).await, json!({ "ok": false, "error": "device_name_invalid" }));
    assert_eq!(first.get("/mirror/runs").await.status, 200, "a rename must not unpair the phone");

    // One phone has a push token; both phones hold relay keys.
    let body = r#"{"action":"register","platform":"ios","token":"ExponentPushToken[abc123]"}"#;
    assert_eq!(exchange(port, first.signed("POST", "/notifications/push-token", body)).await.status, 200);
    let owner = read_companion_relay_owner_config(&registry).unwrap().expect("relay owner config");
    let epochs = RelayEpochs::open(&relay_epochs_path(&registry)).unwrap();
    let keys: Vec<EpochDevice> = [&first, &second].iter().map(|phone| EpochDevice { device_id: phone.device_id.clone(), secret: phone.secret.clone() }).collect();
    assert_eq!(epochs.descriptors(&owner.room_id, &keys, None).unwrap().len(), 2);
    epochs.close();
    let active_relay_keys = || {
        let db = rusqlite::Connection::open(relay_epochs_path(&registry)).unwrap();
        db.query_row("SELECT count(*) FROM relayEpochs WHERE active=1", [], |row| row.get::<_, i64>(0)).unwrap()
    };
    assert_eq!(active_relay_keys(), 2);

    // Both phones hold a stream open.
    let streams: Vec<_> = [&first, &second]
        .iter()
        .map(|phone| tokio::spawn(exchange(port, phone.signed("GET", &format!("/mirror/runs/{RUN_ID}/stream"), ""))))
        .collect();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(streams.iter().all(|stream| !stream.is_finished()), "the streams must be open before the revoke");

    let revoked = runtime.dispatch("revokeAllDevices", json!({})).await;
    assert_eq!(revoked, json!({ "ok": true, "deviceCount": 0, "revokedCount": 2, "pushTokensRemoved": 1 }));
    for stream in streams {
        assert!(tokio::time::timeout(Duration::from_secs(2), stream).await.is_ok(), "a revoked device's stream stayed open");
    }
    assert_eq!(first.get("/mirror/runs").await.status, 401);
    assert_eq!(second.get("/mirror/runs").await.status, 401);
    assert_eq!(runtime.list_devices()["devices"], json!([]));
    assert_eq!(runtime.get_state()["deviceCount"], 0);
    assert!(!std::fs::read_to_string(&registry).unwrap().contains(&first.device_id));
    assert!(!std::fs::read_to_string(bridge_dir.join("push-tokens.json")).unwrap().contains(&first.device_id));
    assert_eq!(active_relay_keys(), 0, "the relay still accepts a revoked device's key");
    let audit = std::fs::read_to_string(bridge_dir.join("audit-log.jsonl")).unwrap();
    assert_eq!(audit.lines().filter(|line| line.contains("\"device_revoked\"")).count(), 2);

    // Nothing left: an honest zero, not a failure.
    assert_eq!(
        runtime.dispatch("revokeAllDevices", json!({})).await,
        json!({ "ok": true, "deviceCount": 0, "revokedCount": 0, "pushTokensRemoved": 0 })
    );
    runtime.stop().await;
}

/// PC resources (18 Dec 2026): a paired phone reads the desktop's load with a
/// signed GET; unsigned, it learns nothing and the desktop is never asked.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_paired_phone_reads_the_host_load_only_signed() {
    let root = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let audit = Arc::new(MemoryAuditChain::default());
    let (runtime, port) = start_bridge(root.path(), Arc::clone(&engine), Arc::clone(&audit)).await;
    let phone = pair(&runtime, port).await;

    let refused = exchange(port, unsigned("GET", "/companion/host-load", "")).await;
    assert_eq!(refused.status, 401);
    assert!(!engine.calls.lock().unwrap().iter().any(|(_, path)| path.contains("host-load")));

    let load = phone.get("/companion/host-load").await;
    assert_eq!(load.status, 200, "{}", load.text);
    assert_eq!(load.json()["snapshot"]["v"], 1);
    assert_eq!(
        engine.calls.lock().unwrap().iter().filter(|(_, path)| path == "/api/codevalanche-desktop/host-load").count(),
        1
    );
}

/// One command id per user action: the bridge forwards a phone's `commandId`
/// on Send, Stop and answers, scoped to the device, with one derived id per
/// engine step of a Send; a resend with a fresh signature is answered from the
/// engine's receipt (marked replayed) and starts nothing; a malformed id is a
/// 400 before the engine.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_resent_command_id_runs_once_and_the_reply_says_it_was_replayed() {
    let root = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (runtime, port) = start_bridge(root.path(), Arc::clone(&engine), Arc::new(MemoryAuditChain::default())).await;
    let phone = pair(&runtime, port).await;
    let workspace = root.path().join("project");
    std::fs::create_dir_all(&workspace).unwrap();
    let body = json!({ "workspaceRoot": workspace.to_string_lossy(), "prompt": "hello", "modelId": "echo-model", "commandId": "cmd_send_0001" }).to_string();

    let first = exchange(port, phone.signed("POST", "/companion/runs", &body)).await;
    assert_eq!(first.status, 200, "{}", first.text);
    assert!(!first.replayed);
    tokio::time::sleep(Duration::from_millis(5)).await;
    let again = exchange(port, phone.signed("POST", "/companion/runs", &body)).await;
    assert_eq!(again.status, 200, "{}", again.text);
    assert!(again.replayed, "the resend is answered from the receipt");
    assert_eq!(again.json()["runId"], RUN_ID);
    assert_eq!(engine.runs_created.load(Ordering::SeqCst), 1, "one Send, one run");

    let scope = format!("device:{}", phone.device_id);
    let sent: Vec<_> = engine.commands.lock().unwrap().iter().take(3).cloned().collect();
    assert_eq!(
        sent,
        vec![
            ("/api/codevalanche-desktop/agent/runs".to_owned(), Some("cmd_send_0001".to_owned()), Some(scope.clone())),
            (format!("/api/codevalanche-desktop/agent/runs/{RUN_ID}/input"), Some("cmd_send_0001:input".to_owned()), Some(scope.clone())),
            (format!("/api/codevalanche-desktop/agent/runs/{RUN_ID}/run"), Some("cmd_send_0001:run".to_owned()), Some(scope.clone())),
        ]
    );

    let stop = json!({ "commandId": "cmd_stop_0001" }).to_string();
    let stopped = exchange(port, phone.signed("POST", &format!("/companion/runs/{RUN_ID}/cancel"), &stop)).await;
    assert_eq!(stopped.status, 200, "{}", stopped.text);
    assert_eq!(engine.commands.lock().unwrap().last().unwrap().1.as_deref(), Some("cmd_stop_0001"));

    let calls = engine.calls.lock().unwrap().len();
    let bad = exchange(port, phone.signed("POST", &format!("/companion/runs/{RUN_ID}/cancel"), &json!({ "commandId": "short" }).to_string())).await;
    assert_eq!((bad.status, bad.json()["error"].clone()), (400, json!("command_id_invalid")));
    assert_eq!(engine.calls.lock().unwrap().len(), calls, "a malformed id never reaches the engine");

    // Without commandId nothing changes: no command headers.
    let plain = exchange(port, phone.signed("POST", &format!("/companion/runs/{RUN_ID}/cancel"), "{}")).await;
    assert_eq!(plain.status, 200);
    assert_eq!(engine.commands.lock().unwrap().last().unwrap().1, None);
    runtime.stop().await;
}

/// Two phones: a busy one does not empty the other one's activity list, and a
/// log that cannot be read is not an empty list.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phones_activity_list_is_its_own_last_entries_and_never_empty_because_the_read_failed() {
    use codevalanche_phone_bridge::compose::{AuditChain, AuditRecord, FileAuditChain};
    let root = tempfile::tempdir().unwrap();
    let log = root.path().join("audit-log.jsonl");
    let audit = Arc::new(FileAuditChain::new(&log));
    let shared: Arc<dyn AuditChain> = audit.clone();
    let (runtime, port) = start_bridge_with(root.path(), Arc::new(FakeEngine::default()), |options| options.audit = Some(shared)).await;
    let phone = pair(&runtime, port).await;
    let stopped = exchange(port, phone.signed("POST", &format!("/companion/runs/{RUN_ID}/cancel"), "{}")).await;
    assert_eq!(stopped.status, 200, "{}", stopped.text);
    for _ in 0..205 {
        audit.append(AuditRecord { device_id: "dev_other".into(), route_id: "companion-run-start".into(), outcome: "write_relayed".into(), ..AuditRecord::default() }).unwrap();
    }
    let read = phone.get("/mirror/audit").await;
    assert_eq!(read.status, 200, "{}", read.text);
    assert_eq!(read.json()["chainValid"], true);
    let routes: Vec<Value> = read.json()["entries"].as_array().unwrap().iter().map(|entry| entry["routeId"].clone()).collect();
    assert!(routes.contains(&json!("companion-run-cancel")), "its own Stop is listed: {routes:?}");
    assert!(!routes.contains(&json!("companion-run-start")), "never another device's: {routes:?}");

    std::fs::remove_file(&log).unwrap();
    std::fs::create_dir(&log).unwrap();
    let unreadable = phone.get("/mirror/audit").await;
    assert_eq!((unreadable.status, unreadable.json()["error"].clone()), (503, json!("audit_unreadable")), "{}", unreadable.text);
    runtime.stop().await;
}
