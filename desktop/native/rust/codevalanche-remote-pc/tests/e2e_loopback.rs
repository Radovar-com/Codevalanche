//! Several PCs, part 2, end to end on 127.0.0.1 over real TLS.
//!
//! PC A is the real Rust bridge host (`compose`, the code inside
//! Codevalanche.exe) with a fake engine; PC B is this crate. B pastes A's
//! pairing key, pairs as a `pc`, waits, A allows it, B reads A's catalog,
//! A removes it, B's next signed request is a 401 and B shows "Removed".
use std::path::Path;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use codevalanche_phone_bridge::compose::EngineFactory;
use codevalanche_phone_bridge::listener::{BridgeRuntime, StartContext};
use codevalanche_phone_bridge::pairing::{build_lan_pairing_envelope, build_signature_payload, sign_request};
use codevalanche_phone_bridge::policy::dispatch::{BoxFuture, Engine, EngineError, EngineRequest, EngineResponse};
use codevalanche_remote_pc::client::CHECK_PATH;
use codevalanche_remote_pc::key::format_pairing_key;
use codevalanche_remote_pc::store::{OsCryptVault, RemotePcStore};
use codevalanche_remote_pc::transport::{exchange, find_home_endpoint, PcExchangeFault};
use codevalanche_remote_pc::{PcConnectFailure, PcPresence, PcReadFailure, RemotePcs, PcRoute};
use serde_json::{json, Value};

#[path = "support/fake_relay.rs"]
mod fake_relay;
#[path = "support/host.rs"]
mod host;

use host::{free_port, mint, pairing_key, until, HostRelay, AWAY_FROM_HOME};

const CONVERSATION_TEXT: &str = "Remote conversation body that must stay in memory";

#[derive(Default)]
struct FakeEngine {
    calls: Mutex<Vec<String>>,
    check_failure: Mutex<Option<u16>>,
}

fn answer(body: Value) -> Result<EngineResponse, EngineError> {
    Ok(EngineResponse { status: 200, content_type: Some("application/json".into()), body: Bytes::from(body.to_string()), command_replayed: false })
}

struct SharedEngine(Arc<FakeEngine>);

impl Engine for SharedEngine {
    fn call(&self, request: EngineRequest) -> BoxFuture<'static, Result<EngineResponse, EngineError>> {
        let engine = Arc::clone(&self.0);
        Box::pin(async move {
            let path = request.path.split('?').next().unwrap_or("").to_owned();
            engine.calls.lock().unwrap().push(format!("{} {path}", request.method));
            if path == "/api/codevalanche-desktop/agent/runs" {
                if let Some(status) = *engine.check_failure.lock().unwrap() {
                    let mut denial = answer(json!({ "ok": false, "error": "unavailable" }))?;
                    denial.status = status;
                    return Ok(denial);
                }
            }
            match path.as_str() {
                "/api/codevalanche-desktop/agent/runs" => answer(json!({ "ok": true, "runs": [{ "runId": "run_a_1", "status": "running" }] })),
                "/api/codevalanche-desktop/host-load" => answer(json!({ "ok": true, "snapshot": {
                    "v": 1, "sampledAt": 1, "hostName": "Birou",
                    "pressure": { "overall": "elevated" },
                    "cpu": { "usedPercent": 91.5 },
                    "memory": { "availableBytes": 1, "totalBytes": 2, "commitPercent": null },
                    "drives": [], "heaviest": []
                } })),
                "/api/codevalanche-desktop/models" => answer(json!({ "ok": true, "models": [{ "id": "echo-model" }] })),
                "/api/codevalanche-desktop/agent/companion" => answer(json!({
                    "ok": true,
                    "workspaces": [{ "id": "ws_1", "name": "project", "conversations": [{
                        "id": "conv_1", "title": "On PC A",
                        "messages": [{ "id": "m1", "role": "assistant", "body": CONVERSATION_TEXT }]
                    }] }]
                })),
                _ => Ok(EngineResponse { status: 404, content_type: Some("application/json".into()), body: Bytes::from(r#"{"ok":false,"error":"not_found"}"#), command_replayed: false }),
            }
        })
    }
}

struct Factory(Arc<FakeEngine>);

impl EngineFactory for Factory {
    fn engine(&self, _context: &StartContext) -> Result<Arc<dyn Engine>, &'static str> {
        Ok(Arc::new(SharedEngine(Arc::clone(&self.0))))
    }
}

/// PC A: the home address the QR names is 127.0.0.1 (a "Wi-Fi" adapter).
async fn start_host(root: &Path, engine: Arc<FakeEngine>) -> (Arc<BridgeRuntime>, u16, String) {
    start_host_with(root, engine, true).await
}

async fn start_host_with(root: &Path, engine: Arc<FakeEngine>, pcs: bool) -> (Arc<BridgeRuntime>, u16, String) {
    start_host_full(root, engine, pcs, "127.0.0.1", None).await
}

async fn start_host_full(root: &Path, engine: Arc<FakeEngine>, pcs: bool, home: &str, relay: Option<HostRelay>) -> (Arc<BridgeRuntime>, u16, String) {
    host::start_host_on(root, Arc::new(Factory(engine)), pcs, home, relay).await
}

/// A raw signed GET, as B would send it, for the 401 after revoke.
async fn raw_signed_get(port: u16, pin: &str, device_id: &str, secret: &str, path: &str) -> u16 {
    let timestamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis().to_string();
    let signature = sign_request(secret, &build_signature_payload("GET", path, &timestamp, Some("")));
    let headers = [
        ("x-codevalanche-device-id", device_id.to_owned()),
        ("x-codevalanche-device-timestamp", timestamp),
        ("x-codevalanche-device-signature", signature),
    ];
    let reply = exchange(&format!("https://127.0.0.1:{port}"), pin, "GET", path, &headers, "", std::time::Duration::from_secs(5)).await.unwrap();
    reply.status
}

fn files_under(dir: &Path) -> Vec<(String, String)> {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| (entry.file_name().to_string_lossy().into_owned(), std::fs::read_to_string(entry.path()).unwrap_or_default()))
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pc_pastes_the_key_waits_is_allowed_reads_the_catalog_and_is_removed_on_revoke() {
    let host_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, port, pin) = start_host(host_root.path(), Arc::clone(&engine)).await;

    let client = RemotePcs::open(client_root.path(), Box::new(OsCryptVault::new(client_root.path())), "Acasa");
    let key = pairing_key(&host).await;

    // Paste → paired as a pc, waiting for Allow on A.
    let view = client.connect_with_key(&key).await.expect("pairing as a pc");
    assert_eq!(view.name, "Birou");
    let PcPresence::WaitingForApproval { match_number } = view.state.clone() else { panic!("expected waiting, got {view:?}") };
    assert_eq!(match_number.len(), 4);
    let devices = host.list_devices()["devices"].as_array().cloned().unwrap();
    assert_eq!(devices.len(), 1, "{devices:?}");
    assert_eq!(devices[0]["matchNumber"], match_number);
    let device_id = devices[0]["deviceId"].as_str().or(devices[0]["id"].as_str()).unwrap().to_owned();
    assert_eq!(client.read_catalog(&view.id).await, Err(PcReadFailure::NotConnected), "nothing is readable before Allow");
    assert_eq!(client.read_load(&view.id).await, Err(PcReadFailure::NotConnected));
    let reads_before_allow = engine.calls.lock().unwrap().len();
    assert_eq!(reads_before_allow, 0, "a pending PC reached the engine: {:?}", engine.calls.lock().unwrap());

    // Allow on A → Connected, and the catalog is read.
    let allowed = host.dispatch("approveDevice", json!({ "deviceId": device_id })).await;
    assert_eq!(allowed["ok"], true, "{allowed}");
    // Even after the host allows it, the client must see a successful
    // confirmation before it unlocks writes or persists approval.
    for status in [403, 429, 503] {
        *engine.check_failure.lock().unwrap() = Some(status);
        let checked = client.check(&view.id).await.unwrap();
        assert_eq!(checked.state, view.state);
        let reopened = RemotePcs::open(client_root.path(), Box::new(OsCryptVault::new(client_root.path())), "Acasa");
        assert_eq!(reopened.get(&view.id).unwrap().state, view.state);
        assert_eq!(reopened.stop_run(&view.id, "run_a_1", "stop_awaiting").await, Err(codevalanche_remote_pc::PcWriteFailure::NotConnected));
        assert!(reopened.pending_commands(&view.id).is_empty());
    }
    *engine.check_failure.lock().unwrap() = None;
    let view = client.wait_for_approval(&view.id, std::time::Duration::from_millis(50)).await.unwrap();
    assert_eq!(view.state, PcPresence::Connected { route: PcRoute::Home });
    let catalog = client.read_catalog(&view.id).await.expect("the catalog");
    assert_eq!(catalog.conversations["workspaces"][0]["conversations"][0]["messages"][0]["body"], CONVERSATION_TEXT);
    assert_eq!(catalog.models["models"][0]["id"], "echo-model");
    assert_eq!(catalog.runs["runs"][0]["runId"], "run_a_1");
    assert_eq!(catalog.load.as_ref().unwrap()["cpu"]["usedPercent"], 91.5, "the catalog carries the load");
    assert_eq!(client.catalog(&view.id), Some(catalog));
    let load = client.read_load(&view.id).await.expect("a load read").expect("a snapshot");
    assert_eq!(load["pressure"]["overall"], "elevated");
    let (kept, received_at) = client.last_load(&view.id).expect("the last load");
    assert_eq!(kept, load);
    assert!(received_at > 0);

    // On B's disk: the record and a sealed secret, never the conversation or the secret in clear.
    let store = RemotePcStore::new(client_root.path(), Box::new(OsCryptVault::new(client_root.path())));
    let record = store.find(&view.id).unwrap().unwrap();
    let secret = store.device_secret(&record.device_id).unwrap().expect("sealed secret");
    assert_eq!(match_number, codevalanche_phone_bridge::pairing::pc_match_number(&device_id, &secret), "both screens show the same number");
    for (file, text) in files_under(store.dir()) {
        assert!(!text.contains(CONVERSATION_TEXT), "{file} holds a remote conversation");
        assert!(!text.contains(&secret), "{file} holds the device secret in clear");
    }

    // A removes B: the next signed request is a 401, B shows Removed and drops its secret.
    let revoked = host.revoke_device(Some(&json!(device_id))).await;
    assert_eq!(revoked["ok"], true, "{revoked}");
    assert_eq!(raw_signed_get(port, &pin, &record.device_id, &secret, CHECK_PATH).await, 401);
    let view = client.check(&view.id).await.unwrap();
    assert_eq!(view.state, PcPresence::Revoked);
    assert_eq!(client.catalog(&view.id), None, "a removed PC's catalog is dropped from memory");
    assert_eq!(client.last_load(&view.id), None);
    assert_eq!(client.read_load(&view.id).await, Err(PcReadFailure::NotConnected));
    assert_eq!(store.device_secret(&record.device_id).unwrap(), None);
    assert_eq!(client.read_catalog(&view.id).await, Err(PcReadFailure::NotConnected));

    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_key_with_another_pin_is_refused_in_the_handshake_and_the_host_sees_no_pairing() {
    let host_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let (host, port, pin) = start_host(host_root.path(), Arc::new(FakeEngine::default())).await;
    let opened = host.open_pairing().await;
    let other = mint(&host_root.path().join("impostor"));
    let qr: Value = serde_json::from_str(opened["qrPayload"].as_str().unwrap()).unwrap();
    let forged = build_lan_pairing_envelope(
        opened["code"].as_str().unwrap(),
        qr["nonce"].as_str().unwrap(),
        &[format!("https://127.0.0.1:{port}")],
        qr["expiresAt"].as_i64().unwrap(),
        &other.spki,
        Some("Birou"),
        None,
    )
    .unwrap();

    let client = RemotePcs::open(client_root.path(), Box::new(OsCryptVault::new(client_root.path())), "Acasa");
    assert_eq!(client.connect_with_key(&format_pairing_key(&forged)).await.unwrap_err(), PcConnectFailure::WrongPc);
    assert_eq!(host.list_devices()["devices"], json!([]));
    let health = exchange(&format!("https://127.0.0.1:{port}"), &pin, "GET", "/health", &[], "", std::time::Duration::from_secs(5)).await.unwrap();
    assert_eq!(health.json()["pairingOpen"], true, "the window must not be spent by a refused handshake");
    assert!(client.list().is_empty());
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_home_pick_skips_a_dead_endpoint_and_takes_the_next_in_order() {
    let host_root = tempfile::tempdir().unwrap();
    let (host, port, pin) = start_host(host_root.path(), Arc::new(FakeEngine::default())).await;
    let dead = format!("https://127.0.0.1:{}", free_port());
    let live = format!("https://127.0.0.1:{port}");
    let started = std::time::Instant::now();
    assert_eq!(find_home_endpoint(&[dead.clone(), live.clone()], &pin).await, Ok(live));
    // Windows answers a closed loopback port only after its SYN retries (~2 s):
    // the dead endpoint costs at most its 1.5 s budget, never more.
    let budget = codevalanche_remote_pc::transport::HOME_PROBE_BUDGET;
    assert!(started.elapsed() < budget + std::time::Duration::from_millis(700), "{:?}", started.elapsed());
    assert_eq!(find_home_endpoint(&[dead], &pin).await, Err(PcExchangeFault::Unreachable));
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn with_pc_access_off_on_the_host_the_paste_says_so_and_nothing_is_kept() {
    let host_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let (host, _port, _pin) = start_host_with(host_root.path(), Arc::new(FakeEngine::default()), false).await;
    let opened = host.open_pairing().await;
    assert!(opened.get("pairingKey").is_none(), "no key is offered while PCs may not pair: {opened}");
    // The phone QR's envelope pasted anyway, as a key.
    let key = format_pairing_key(opened["qrPayload"].as_str().unwrap());
    let client = RemotePcs::open(client_root.path(), Box::new(OsCryptVault::new(client_root.path())), "Acasa");
    assert_eq!(client.connect_with_key(&key).await.unwrap_err(), PcConnectFailure::TurnedOffOnHost);
    assert_eq!(host.list_devices()["devices"], json!([]));
    assert!(client.list().is_empty());
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refuse_on_the_host_while_waiting_is_not_approved_and_the_key_is_forgotten() {
    let host_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let (host, _port, _pin) = start_host(host_root.path(), Arc::new(FakeEngine::default())).await;
    let client = RemotePcs::open(client_root.path(), Box::new(OsCryptVault::new(client_root.path())), "Acasa");
    let view = client.connect_with_key(&pairing_key(&host).await).await.unwrap();
    assert!(matches!(view.state, PcPresence::WaitingForApproval { .. }));
    let device_id = host.list_devices()["devices"][0]["deviceId"].as_str().unwrap().to_owned();
    // "Refuse" on A is a revoke of the waiting device.
    assert_eq!(host.revoke_device(Some(&json!(device_id))).await["ok"], true);
    let ended = client.wait_for_approval(&view.id, std::time::Duration::from_millis(50)).await.unwrap();
    assert_eq!(ended.state, PcPresence::NotApproved);
    assert!(client.list().is_empty(), "a refused key is forgotten");
    let store = RemotePcStore::new(client_root.path(), Box::new(OsCryptVault::new(client_root.path())));
    assert!(files_under(store.dir()).iter().all(|(_, text)| !text.contains(&device_id)));
    host.stop().await;
}

/// Away from home: the key's LAN address does not answer, so B pairs, waits,
/// is allowed, reads the catalog and is removed, all through the relay. The
/// relay forwards only sealed frames; B's disk holds no conversation.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn away_from_home_a_pc_pairs_and_reads_through_the_relay_and_a_revoke_ends_it() {
    let host_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (relay, relay_origin) = fake_relay::FakeRelay::start().await;
    let host_relay = HostRelay { origin: "wss://relay.invalid".into(), dial: Some(relay_origin.clone()) };
    let (host, _port, _pin) = start_host_full(host_root.path(), Arc::clone(&engine), true, AWAY_FROM_HOME, Some(host_relay)).await;
    until("the host's relay socket", || relay.desktop_connected()).await;

    let client = RemotePcs::open(client_root.path(), Box::new(OsCryptVault::new(client_root.path())), "Acasa");
    client.dial_relay_at(Some(relay_origin.clone()));
    let key = pairing_key(&host).await;
    let envelope = codevalanche_remote_pc::key::parse_pairing_key(&key, codevalanche_phone_bridge::audit::now_ms() as i64).unwrap();
    assert!(envelope.relay.is_some(), "the key carries the relay route");

    let view = client.connect_with_key(&key).await.expect("pairing through the relay");
    assert!(matches!(view.state, PcPresence::WaitingForApproval { .. }), "{view:?}");
    assert!(relay.phone_logins.lock().unwrap().contains(&"pair".to_owned()), "the pair key went through the relay");
    let devices = host.list_devices()["devices"].as_array().cloned().unwrap();
    assert_eq!(devices.len(), 1, "{devices:?}");
    let device_id = devices[0]["deviceId"].as_str().or(devices[0]["id"].as_str()).unwrap().to_owned();
    assert_eq!(engine.calls.lock().unwrap().len(), 0, "a pending PC reached the engine");

    let allowed = host.dispatch("approveDevice", json!({ "deviceId": device_id })).await;
    assert_eq!(allowed["ok"], true, "{allowed}");
    until("the device key on the relay", || relay.has_active("device")).await;
    let view = client.wait_for_approval(&view.id, std::time::Duration::from_millis(50)).await.unwrap();
    assert_eq!(view.state, PcPresence::Connected { route: PcRoute::Internet });
    let catalog = client.read_catalog(&view.id).await.expect("the catalog through the relay");
    assert_eq!(catalog.conversations["workspaces"][0]["conversations"][0]["messages"][0]["body"], CONVERSATION_TEXT);
    assert_eq!(catalog.models["models"][0]["id"], "echo-model");
    assert_eq!(catalog.load.as_ref().unwrap()["cpu"]["usedPercent"], 91.5);
    assert!(relay.phone_frames.load(std::sync::atomic::Ordering::SeqCst) >= 4, "the reads crossed the relay");
    assert_eq!(client.get(&view.id).unwrap().state, PcPresence::Connected { route: PcRoute::Internet });

    let store = RemotePcStore::new(client_root.path(), Box::new(OsCryptVault::new(client_root.path())));
    let record = store.find(&view.id).unwrap().unwrap();
    assert!(record.relay.is_some(), "the relay route from /pair is kept");
    let secret = store.device_secret(&record.device_id).unwrap().unwrap();
    for (file, text) in files_under(store.dir()) {
        if file.ends_with(".json") {
            assert!(!text.contains(CONVERSATION_TEXT), "{file} holds a remote conversation");
            assert!(!text.contains(&secret), "{file} holds the device secret in clear");
        }
    }

    // A removes B: the relay closes B's socket (4001) and B shows Removed.
    let revoked = host.revoke_device(Some(&json!(device_id))).await;
    assert_eq!(revoked["ok"], true, "{revoked}");
    let mut state = None;
    for _ in 0..100 {
        let view = client.check(&view.id).await.unwrap();
        if view.state == PcPresence::Revoked {
            state = Some(view.state);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(state, Some(PcPresence::Revoked));
    assert_eq!(store.device_secret(&record.device_id).unwrap(), None, "the secret is dropped");
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn away_from_home_remove_tells_the_other_pc_through_the_relay_and_its_answer_is_not_cut_off() {
    let host_root = tempfile::tempdir().unwrap();
    let client_root = tempfile::tempdir().unwrap();
    let (relay, relay_origin) = fake_relay::FakeRelay::start().await;
    let host_relay = HostRelay { origin: "wss://relay.invalid".into(), dial: Some(relay_origin.clone()) };
    let (host, _, _) = start_host_full(host_root.path(), Arc::new(FakeEngine::default()), true, AWAY_FROM_HOME, Some(host_relay)).await;
    until("the host's relay socket", || relay.desktop_connected()).await;
    let client = RemotePcs::open(client_root.path(), Box::new(OsCryptVault::new(client_root.path())), "Acasa");
    client.dial_relay_at(Some(relay_origin.clone()));
    let view = client.connect_with_key(&pairing_key(&host).await).await.expect("pairing through the relay");
    let device_id = host.list_devices()["devices"][0]["deviceId"].as_str().unwrap().to_owned();
    assert_eq!(host.dispatch("approveDevice", json!({ "deviceId": device_id })).await["ok"], true);
    until("the device key on the relay", || relay.has_active("device")).await;
    let view = client.wait_for_approval(&view.id, std::time::Duration::from_millis(50)).await.unwrap();
    assert_eq!(view.state, PcPresence::Connected { route: PcRoute::Internet });

    // The revoke drops this PC's relay keys; its sealed answer must still
    // arrive and say "confirmed".
    let frames_before = relay.phone_frames.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(client.forget_remote(&view.id).await, Ok(true), "the answer crossed the relay before the revoke");
    assert!(relay.phone_frames.load(std::sync::atomic::Ordering::SeqCst) > frames_before);
    assert!(client.list().is_empty());
    until("the other PC drops this PC", || host.list_devices()["devices"] == json!([])).await;
    until("its relay key is dropped", || !relay.has_active("device")).await;
    host.stop().await;
}
