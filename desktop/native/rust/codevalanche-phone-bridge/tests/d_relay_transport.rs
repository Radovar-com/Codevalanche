//! The real encrypted transport (desktop role) against a fake relay worker on
//! ws://127.0.0.1: ports of tests/adapters/companion-transport.test.mjs
//! (exchange, cancel, replay, wrong token, OFF/abort), the heartbeat/probe
//! tests of companion-reconnect.test.mjs, the pair-key expiry test of
//! companion-relay-host.test.mjs (7bf279b660), and the shared-registry rule:
//! a phone paired THROUGH the relay is the same registry record the LAN
//! listener verifies (the relay keeps no device store of its own).

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use codevalanche_phone_bridge::relay::adapter::*;
use codevalanche_phone_bridge::relay::binding::*;
use codevalanche_phone_bridge::relay::crypto::{self, Direction, KeyKind, Reassembler, RelayDescriptor};
use codevalanche_phone_bridge::relay::owner::OwnerRelayConfig;
use codevalanche_phone_bridge::relay::runtime::RuntimeOptions;
use codevalanche_phone_bridge::relay::stores::{pair_device_id, EpochDevice, EpochPending, RelayEpochs, ReplayStore, SqliteReplayStore};
use codevalanche_phone_bridge::relay::transport::*;
use codevalanche_phone_bridge::relay::ws;
use codevalanche_phone_bridge::relay::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

const ROOM: &str = "owner-room";
const HOST_TOKEN: &str = "hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh";

async fn until(what: &str, mut predicate: impl FnMut() -> bool) {
    // Deadline in wall time, generous for loaded machines.
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while std::time::Instant::now() < deadline {
        if predicate() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("did not reach: {what}");
}

fn now_ms() -> u64 {
    codevalanche_phone_bridge::audit::now_ms()
}

// ---------- fake relay worker ----------

#[derive(Default)]
struct FakeRelay {
    /// The relay answers 'ping' with 'pong' only while true.
    silent: AtomicBool,
    registered: Mutex<Vec<Value>>,
    revoked: Mutex<Vec<String>>,
    refused: Mutex<Vec<String>>,
    /// Opaque desktop->phone frames.
    to_phone: Mutex<Vec<Value>>,
    pings: AtomicUsize,
    ping_times: Mutex<Vec<std::time::Instant>>,
    /// Inject text towards the current desktop socket.
    inject: Mutex<Option<mpsc::UnboundedSender<String>>>,
    connections: AtomicUsize,
}

impl FakeRelay {
    async fn start() -> (Arc<FakeRelay>, String) {
        let relay = Arc::new(FakeRelay::default());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://127.0.0.1:{}/v1/companion-relay/{ROOM}", listener.local_addr().unwrap().port());
        let me = relay.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let me = me.clone();
                tokio::spawn(async move { me.serve(stream).await });
            }
        });
        (relay, url)
    }

    async fn serve(self: Arc<Self>, stream: tokio::net::TcpStream) {
        let Ok((path, head, (mut reader, mut writer))) = ws::accept(stream).await else { return };
        assert_eq!(path, format!("/v1/companion-relay/{ROOM}"));
        assert!(!head.to_ascii_lowercase().contains("\norigin:"), "the desktop sends no Origin header");
        self.connections.fetch_add(1, Ordering::SeqCst);
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        *self.inject.lock().unwrap() = Some(tx.clone());
        let writer_task = tokio::spawn(async move {
            while let Some(text) = rx.recv().await {
                if text == "\u{0}close" {
                    let _ = writer.close().await;
                    break;
                }
                if writer.send_text(&text).await.is_err() {
                    break;
                }
            }
        });
        let close = |tx: &mpsc::UnboundedSender<String>| {
            let _ = tx.send("\u{0}close".into());
        };
        while let Ok(Some(message)) = reader.next().await {
            let ws::WsMessage::Text(text) = message else { continue };
            if text == "ping" {
                self.ping_times.lock().unwrap().push(std::time::Instant::now());
                self.pings.fetch_add(1, Ordering::SeqCst);
                if !self.silent.load(Ordering::SeqCst) {
                    let _ = tx.send("pong".into());
                }
                continue;
            }
            let m: Value = serde_json::from_str(&text).unwrap();
            match m["type"].as_str().unwrap() {
                "authenticate" => {
                    if m["role"] != "desktop" || crypto::token_hash(m["routeToken"].as_str().unwrap_or("")) != crypto::token_hash(HOST_TOKEN) {
                        close(&tx);
                        break;
                    }
                    let _ = tx.send(json!({"type": "ready", "role": "desktop", "roomId": ROOM, "devices": []}).to_string());
                }
                "device.register" => {
                    // The worker refuses a pair key expiring > its now + 300 s (1008 relay_message_refused).
                    if let Some(expires) = m.get("expiresAtMs").and_then(Value::as_u64) {
                        if expires > now_ms() + 300_000 {
                            self.refused.lock().unwrap().push("relay_message_refused".into());
                            close(&tx);
                            break;
                        }
                    }
                    self.registered.lock().unwrap().push(m.clone());
                    let _ = tx.send(json!({"type": "registered", "controlId": m["controlId"], "device": {"deviceId": m["deviceId"], "epoch": m["epoch"], "nextSendSequence": 1}}).to_string());
                }
                "device.revoke" => {
                    self.revoked.lock().unwrap().push(m["deviceId"].as_str().unwrap().to_string());
                    let _ = tx.send(json!({"type": "revoked", "controlId": m["controlId"]}).to_string());
                }
                "opaque" => {
                    assert_eq!(m["direction"], "desktop_to_phone");
                    self.to_phone.lock().unwrap().push(m);
                }
                other => panic!("unexpected {other}"),
            }
        }
        writer_task.abort();
    }

    fn send_to_desktop(&self, frame: &Value) {
        let _ = self.inject.lock().unwrap().as_ref().unwrap().send(frame.to_string());
    }
}

// ---------- phone side ----------

struct Phone {
    key: RelayDescriptor,
    sequence: u64,
}

impl Phone {
    fn new(key: RelayDescriptor) -> Self {
        Phone { key, sequence: 0 }
    }
    fn frame(&mut self, request_id: &str, payload: &Value) -> Value {
        self.sequence += 1;
        crypto::seal(&self.key, self.sequence, Direction::PhoneToDesktop, request_id, payload).unwrap()
    }
    fn request(&mut self, relay: &FakeRelay, packet: &Value) {
        let request_id = packet["requestId"].as_str().unwrap().to_string();
        for part in crypto::fragment(packet).unwrap() {
            let frame = self.frame(&request_id, &part);
            relay.send_to_desktop(&frame);
        }
    }
    /// Wait for and decrypt the reply to `request_id`.
    async fn response(&self, relay: &FakeRelay, request_id: &str) -> Value {
        let mut assembly = Reassembler::default();
        let mut seen = 0;
        for _ in 0..4000 {
            let frames: Vec<Value> = relay.to_phone.lock().unwrap().clone();
            for frame in frames.iter().skip(seen) {
                seen += 1;
                if frame["deviceId"] == self.key.device_id.as_str() && frame["requestId"] == request_id {
                    let plain = crypto::open(&self.key, frame).unwrap();
                    if let Some(packet) = assembly.accept(&plain, "phone").unwrap() {
                        return packet;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("no response for {request_id}");
    }
}

fn body(packet: &Value) -> Value {
    serde_json::from_slice(&STANDARD.decode(packet["bodyBase64"].as_str().unwrap()).unwrap()).unwrap()
}

// ---------- plain transport fixtures ----------

#[derive(Default)]
struct MemStore(Mutex<HashMap<String, u64>>);
impl ReplayStore for MemStore {
    fn load(&self, room: &str, device: &str, epoch: u64, direction: Direction) -> Result<u64, String> {
        Ok(*self.0.lock().unwrap().get(&format!("{room}/{device}/{epoch}/{}", direction.as_str())).unwrap_or(&0))
    }
    fn save(&self, room: &str, device: &str, epoch: u64, direction: Direction, sequence: u64) -> Result<(), String> {
        let mut m = self.0.lock().unwrap();
        let key = format!("{room}/{device}/{epoch}/{}", direction.as_str());
        if sequence <= *m.get(&key).unwrap_or(&0) {
            return Err("counter_regression".into());
        }
        m.insert(key, sequence);
        Ok(())
    }
}

struct Devices(Vec<RelayDescriptor>);
impl RelayDeviceSource for Devices {
    fn get_devices(&self) -> BoxFuture<Result<Vec<RelayDescriptor>, String>> {
        let rows = self.0.clone();
        Box::pin(async move { Ok(rows) })
    }
}

fn device() -> RelayDescriptor {
    RelayDescriptor { room_id: ROOM.into(), device_id: "dev_one".into(), epoch: 1, key_kind: KeyKind::Device, secret: "a".repeat(64), expires_at_ms: None }
}

fn transport(dial: &str, token: &str, timing: TransportTiming, enabled: bool) -> CompanionEncryptedTransport {
    CompanionEncryptedTransport::new(
        enabled,
        TransportOptions {
            url: format!("wss://relay.example/v1/companion-relay/{ROOM}"),
            room_id: ROOM.into(),
            host_token: token.into(),
            replay_store: Arc::new(MemStore::default()),
            devices: Arc::new(Devices(vec![device()])),
            dial_override: Some(dial.into()),
            timing,
        },
    )
    .unwrap()
}

#[derive(Default)]
struct Seen {
    requests: Mutex<Vec<Value>>,
    cancels: Mutex<Vec<String>>,
    closes: AtomicUsize,
}

fn callbacks(seen: &Arc<Seen>) -> RelayCallbacks {
    let (a, b, c) = (seen.clone(), seen.clone(), seen.clone());
    RelayCallbacks {
        on_request: Arc::new(move |p| a.requests.lock().unwrap().push(p)),
        on_cancel: Arc::new(move |id| b.cancels.lock().unwrap().push(id)),
        on_close: Arc::new(move || {
            c.closes.fetch_add(1, Ordering::SeqCst);
        }),
    }
}

fn get(request_id: &str, path: &str) -> Value {
    json!({"requestId": request_id, "method": "GET", "path": path, "deviceHeaders": {"x-codevalanche-device-id": "dev_one", "x-codevalanche-device-timestamp": "1", "x-codevalanche-device-signature": "sig"}, "bodyBase64": ""})
}

#[tokio::test]
async fn desktop_and_phone_exchange_encrypted_requests_responses_and_cancels_through_the_relay() {
    let (relay, dial) = FakeRelay::start().await;
    let seen = Arc::new(Seen::default());
    let channel = transport(&dial, HOST_TOKEN, TransportTiming::default(), true).connect(callbacks(&seen), AbortSignal::new()).await.unwrap();
    assert_eq!(relay.registered.lock().unwrap()[0]["deviceId"], "dev_one");
    assert!(relay.registered.lock().unwrap()[0].get("expiresAtMs").is_none());
    channel.activate();
    let mut phone = Phone::new(device());
    phone.request(&relay, &get("req_1", "/mirror/runs"));
    until("request delivered", || seen.requests.lock().unwrap().len() == 1).await;
    assert_eq!(seen.requests.lock().unwrap()[0]["path"], "/mirror/runs");
    channel
        .send(json!({"requestId": "req_1", "status": 200, "contentType": "application/json", "responseHeaders": {}, "bodyBase64": STANDARD.encode(r#"{"ok":true}"#)}))
        .await
        .unwrap();
    let reply = phone.response(&relay, "req_1").await;
    assert_eq!(reply["status"], 200);
    assert_eq!(body(&reply)["ok"], true);
    // Cancel of a request still in flight.
    phone.request(&relay, &get("req_2", "/mirror/events?wait=25000"));
    until("second request", || seen.requests.lock().unwrap().len() == 2).await;
    let cancel = phone.frame("req_2", &json!({"kind": "cancel", "requestId": "req_2"}));
    relay.send_to_desktop(&cancel);
    until("cancel delivered", || seen.cancels.lock().unwrap().as_slice() == ["req_2"]).await;
    assert!(channel.send(json!({"requestId": "req_2", "status": 200, "contentType": "application/json", "responseHeaders": {}, "bodyBase64": ""})).await.is_err(), "a cancelled route has no response");
    // A replayed phone frame (same sequence) is refused and closes the link.
    relay.send_to_desktop(&cancel);
    until("closed on replay", || seen.closes.load(Ordering::SeqCst) == 1).await;
    channel.close();
}

#[tokio::test]
async fn wrong_host_token_off_and_abort_never_produce_a_channel() {
    let (relay, dial) = FakeRelay::start().await;
    let seen = Arc::new(Seen::default());
    assert!(transport(&dial, &"x".repeat(43), TransportTiming::default(), true).connect(callbacks(&seen), AbortSignal::new()).await.is_err());
    assert_eq!(transport(&dial, HOST_TOKEN, TransportTiming::default(), false).connect(callbacks(&seen), AbortSignal::new()).await.err().as_deref(), Some("relay_off"));
    let signal = AbortSignal::new();
    signal.abort();
    assert!(transport(&dial, HOST_TOKEN, TransportTiming::default(), true).connect(callbacks(&seen), signal).await.is_err());
    assert!(relay.registered.lock().unwrap().is_empty());
}

#[tokio::test]
async fn transport_sends_a_heartbeat_after_idle_and_drops_a_socket_that_stays_silent() {
    let (relay, dial) = FakeRelay::start().await;
    let seen = Arc::new(Seen::default());
    let timing = TransportTiming { heartbeat_idle_ms: 300, heartbeat_timeout_ms: 1000 };
    let connected = std::time::Instant::now();
    let channel = transport(&dial, HOST_TOKEN, timing, true).connect(callbacks(&seen), AbortSignal::new()).await.unwrap();
    until("first ping", || relay.pings.load(Ordering::SeqCst) >= 1).await;
    assert!(relay.ping_times.lock().unwrap()[0] - connected >= Duration::from_millis(300), "no ping before the idle window");
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(seen.closes.load(Ordering::SeqCst), 0, "answered heartbeat keeps the socket");
    until("next heartbeat after the pong", || relay.pings.load(Ordering::SeqCst) >= 2).await;
    relay.silent.store(true, Ordering::SeqCst);
    until("silent socket closed so the owner reconnects", || seen.closes.load(Ordering::SeqCst) == 1).await;
    channel.close();
}

#[tokio::test]
async fn transport_probe_answers_true_on_pong_false_on_silence_and_reports_last_activity() {
    let (relay, dial) = FakeRelay::start().await;
    let seen = Arc::new(Seen::default());
    let before = now_ms();
    let channel = transport(&dial, HOST_TOKEN, TransportTiming::default(), true).connect(callbacks(&seen), AbortSignal::new()).await.unwrap();
    let first = channel.last_activity_at().unwrap();
    assert!(first >= before);
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(channel.probe(Duration::from_secs(2)).unwrap().await);
    assert!(channel.last_activity_at().unwrap() > first);
    relay.silent.store(true, Ordering::SeqCst);
    assert!(!channel.probe(Duration::from_millis(200)).unwrap().await);
    channel.close();
    assert!(!channel.probe(Duration::from_secs(2)).unwrap().await);
}

// ---------- QR pairing through the relay with ONE shared registry ----------

/// Stand-in for part b's registry: the one device store. The LAN listener
/// verifies against it, the relay reads its descriptors from it.
struct SharedRegistry {
    devices: Mutex<Vec<EpochDevice>>,
    pending: Mutex<Option<EpochPending>>,
    epochs: RelayEpochs,
}

impl SharedRegistry {
    /// What the LAN listener does with the device headers.
    fn lan_verify(&self, device_id: &str, signature: &str, path: &str) -> Option<(String, String)> {
        self.devices
            .lock()
            .unwrap()
            .iter()
            .find(|d| d.device_id == device_id && signature == crypto::sha256_hex(format!("{}:{path}", d.secret).as_bytes()))
            .map(|d| (d.device_id.clone(), d.secret.clone()))
    }
}

struct Registry(Arc<SharedRegistry>);
impl RelayRegistry for Registry {
    fn relay_descriptors(&self, room_id: &str) -> BoxFuture<Result<Vec<RelayDescriptor>, String>> {
        let r = self.0.clone();
        let room = room_id.to_string();
        Box::pin(async move {
            let devices = r.devices.lock().unwrap().clone();
            let pending = r.pending.lock().unwrap().clone();
            r.epochs.descriptors(&room, &devices, pending.as_ref())
        })
    }
}

/// The bridge: /pair writes into the shared registry; everything else is
/// verified exactly as the LAN listener verifies.
struct Bridge(Arc<SharedRegistry>);
impl BridgeRequestHandler for Bridge {
    fn handle(&self, request: RelayHttpRequest, _signal: AbortSignal) -> BoxFuture<Result<RelayHttpResponse, String>> {
        let r = self.0.clone();
        Box::pin(async move {
            let reply = |status: u16, body: Value| Ok(RelayHttpResponse { status, content_type: Some("application/json".into()), headers: vec![], body: body.to_string().into_bytes(), after_sent: None });
            if request.method == "POST" && request.path == "/pair" {
                let asked: Value = serde_json::from_slice(&request.body).unwrap();
                let open = r.pending.lock().unwrap().take();
                let Some(open) = open.filter(|p| asked["nonce"] == p.nonce.as_str()) else { return reply(401, json!({"ok": false})) };
                let _ = open;
                let device = EpochDevice { device_id: "dev_new".into(), secret: "c".repeat(64) };
                r.devices.lock().unwrap().push(device.clone());
                return reply(200, json!({"ok": true, "deviceId": device.device_id, "deviceSecret": device.secret}));
            }
            let header = |n: &str| request.headers.iter().find(|(k, _)| k == n).map(|(_, v)| v.clone()).unwrap_or_default();
            match r.lan_verify(&header(DEVICE_ID_HEADER), &header(DEVICE_SIGNATURE_HEADER), &request.path) {
                Some((id, _)) => reply(200, json!({"ok": true, "device": id})),
                None => reply(401, json!({"ok": false, "error": "unauthorized"})),
            }
        })
    }
}

struct LocalTransports(String);
impl TransportFactory for LocalTransports {
    fn create(&self, config: &OwnerRelayConfig, store: Arc<dyn ReplayStore>, devices: Arc<dyn RelayDeviceSource>) -> Result<Arc<dyn RelayConnector>, String> {
        Ok(Arc::new(CompanionEncryptedTransport::new(
            true,
            TransportOptions {
                url: config.url.clone(),
                room_id: config.room_id.clone(),
                host_token: config.host_token.clone(),
                replay_store: store,
                devices,
                dial_override: Some(self.0.clone()),
                timing: Default::default(),
            },
        )?))
    }
}

#[tokio::test]
async fn a_phone_paired_through_the_relay_is_the_same_registry_record_the_lan_listener_verifies() {
    let (relay, dial) = FakeRelay::start().await;
    let dir = tempfile::tempdir().unwrap();
    let nonce = "d".repeat(64);
    let registry = Arc::new(SharedRegistry {
        devices: Mutex::new(vec![]),
        // The full 300 s verifier window: the pair key must still register (7bf279b660).
        pending: Mutex::new(Some(EpochPending { nonce: nonce.clone(), expires_at: now_ms() + 300_000 })),
        epochs: RelayEpochs::open(&dir.path().join("epochs.sqlite")).unwrap(),
    });
    let bridge = registry.clone();
    let binding = CompanionRelayBinding::new(BindingParts {
        config: Some(OwnerRelayConfig { url: format!("wss://relay.example/v1/companion-relay/{ROOM}"), room_id: ROOM.into(), host_token: HOST_TOKEN.into() }),
        replay_store_path: dir.path().join("counters.sqlite"),
        registry: Arc::new(Registry(registry.clone())),
        dispatchers: Arc::new(move || Arc::new(CompanionRelayAdapter::new(Arc::new(Bridge(bridge.clone())))) as Arc<dyn RelayDispatcher>),
        transports: Arc::new(LocalTransports(dial)),
        stores: Arc::new(SqliteReplayStoreFactory),
        runtime_options: RuntimeOptions { reconnect_delay_ms: 10, sleep_check_ms: 0, ..Default::default() },
    });
    binding.start().await.unwrap();
    assert!(binding.is_connected());
    assert!(relay.refused.lock().unwrap().is_empty(), "the pair key fits the relay 300 s ceiling");
    let pair_id = pair_device_id(ROOM, &nonce);
    let registered = relay.registered.lock().unwrap().clone();
    assert_eq!(registered.len(), 1);
    assert_eq!(registered[0]["deviceId"], pair_id.as_str());
    assert!(registered[0]["expiresAtMs"].as_u64().unwrap() <= now_ms() + 270_000);

    // The phone scanned the QR: it knows the nonce, so the pair key.
    let pair_key = binding_pair_key(&registered[0], &nonce);
    let mut qr_phone = Phone::new(pair_key);
    qr_phone.request(&relay, &json!({"requestId": "req_pair", "method": "POST", "path": "/pair", "deviceHeaders": {}, "bodyBase64": STANDARD.encode(json!({"nonce": nonce}).to_string())}));
    let reply = qr_phone.response(&relay, "req_pair").await;
    assert_eq!(reply["status"], 200);
    let issued = body(&reply);
    let (device_id, secret) = (issued["deviceId"].as_str().unwrap().to_string(), issued["deviceSecret"].as_str().unwrap().to_string());
    // The relay enrolled exactly the registry's record for that device.
    let enrolled = relay.registered.lock().unwrap().iter().find(|m| m["deviceId"] == device_id.as_str()).cloned().expect("device enrolled at the relay");
    let lan_record = registry.lan_verify(&device_id, &crypto::sha256_hex(format!("{secret}:/mirror/runs").as_bytes()), "/mirror/runs");
    assert_eq!(lan_record, Some((device_id.clone(), secret.clone())), "the LAN listener knows the relay-paired phone");
    let relay_key = registry.epochs.descriptors(ROOM, &registry.devices.lock().unwrap(), None).unwrap().into_iter().find(|d| d.device_id == device_id).unwrap();
    assert_eq!(relay_key.secret, secret);
    assert_eq!(enrolled["routeTokenHash"].as_str().unwrap(), crypto::derive_credentials(&relay_key).unwrap().route_token_hash);
    // The receipt closes the one-shot QR route.
    let receipt = qr_phone.frame("req_pair", &json!({"kind": "pair.received", "requestId": "req_pair"}));
    relay.send_to_desktop(&receipt);
    until("QR route revoked after the receipt", || relay.revoked.lock().unwrap().contains(&pair_id)).await;

    // Same phone, now over the relay with its device key: verified by the same LAN check.
    let mut phone = Phone::new(relay_key);
    let signature = crypto::sha256_hex(format!("{secret}:/mirror/runs").as_bytes());
    phone.request(&relay, &json!({"requestId": "req_after_pair", "method": "GET", "path": "/mirror/runs", "deviceHeaders": {"x-codevalanche-device-id": device_id, "x-codevalanche-device-timestamp": "1", "x-codevalanche-device-signature": signature}, "bodyBase64": ""}));
    let answer = phone.response(&relay, "req_after_pair").await;
    assert_eq!(answer["status"], 200);
    assert_eq!(body(&answer)["device"], device_id.as_str());
    binding.stop();
    let _ = SqliteReplayStore::open; // the real counters store was used
}

/// The phone side of the QR key: the relay registered `deviceId`/`epoch`, the
/// secret is the QR nonce.
fn binding_pair_key(registered: &Value, nonce: &str) -> RelayDescriptor {
    RelayDescriptor {
        room_id: ROOM.into(),
        device_id: registered["deviceId"].as_str().unwrap().into(),
        epoch: registered["epoch"].as_u64().unwrap(),
        key_kind: KeyKind::Pair,
        secret: nonce.into(),
        expires_at_ms: registered["expiresAtMs"].as_u64(),
    }
}

/// ONE short live probe (run explicitly with `--ignored`): TLS + RFC 6455 +
/// authenticate against the public relay, in a fresh room derived from a
/// random throwaway token (never a real owner token). No device is
/// registered; the channel is closed at once.
#[tokio::test]
#[ignore = "connects to the live public relay over the internet"]
async fn live_probe_against_the_public_relay_with_a_random_fresh_room() {
    use codevalanche_phone_bridge::relay::owner::COMPANION_RELAY_PUBLIC_ORIGIN;
    use codevalanche_phone_bridge::relay::stores::derive_companion_relay_room_id;
    use rand::RngCore;
    let mut raw = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut raw);
    let token = crypto::b64(&raw);
    let room = derive_companion_relay_room_id(&token).unwrap();
    let transport = CompanionEncryptedTransport::new(
        true,
        TransportOptions {
            url: format!("{COMPANION_RELAY_PUBLIC_ORIGIN}/v1/companion-relay/{room}"),
            room_id: room.clone(),
            host_token: token,
            replay_store: Arc::new(MemStore::default()),
            devices: Arc::new(Devices(vec![])),
            dial_override: None,
            timing: TransportTiming::default(),
        },
    )
    .unwrap();
    let seen = Arc::new(Seen::default());
    let started = std::time::Instant::now();
    let channel = transport.connect(callbacks(&seen), AbortSignal::new()).await.expect("authenticated ready from the public relay");
    let ready_ms = started.elapsed().as_millis();
    let probe = channel.probe(Duration::from_secs(5)).unwrap().await;
    channel.close();
    eprintln!("live relay: ready in {ready_ms} ms, ping answered: {probe}");
    assert!(probe);
}
