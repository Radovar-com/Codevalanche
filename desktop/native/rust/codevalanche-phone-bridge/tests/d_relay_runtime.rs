//! Ports of desktop/bridge/__tests__/outbound-relay-runtime.test.mjs,
//! companion-relay-binding.test.mjs, the adapter validation tests of
//! outbound-relay.test.mjs and the lan/lan_relay test of companion-relay-host.
//! The real bridge is another part, so a fake bridge dispatcher stands in.

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use codevalanche_phone_bridge::relay::adapter::*;
use codevalanche_phone_bridge::relay::binding::*;
use codevalanche_phone_bridge::relay::crypto::{KeyKind, RelayDescriptor};
use codevalanche_phone_bridge::relay::owner::OwnerRelayConfig;
use codevalanche_phone_bridge::relay::runtime::*;
use codevalanche_phone_bridge::relay::stores::ReplayStore;
use codevalanche_phone_bridge::relay::*;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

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

/// Local newtype so test fakes can implement the crate's traits.
struct Shared<T>(Arc<T>);
impl<T> Clone for Shared<T> {
    fn clone(&self) -> Self {
        Shared(self.0.clone())
    }
}
impl<T> std::ops::Deref for Shared<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

// ---------- fake channel / connector ----------

struct FakeChannel {
    callbacks: RelayCallbacks,
    replies: Mutex<Vec<Value>>,
    closed: AtomicBool,
    revoked: Mutex<Vec<String>>,
    drop_reply: AtomicBool,
    refreshes: AtomicUsize,
    descriptors: Arc<Mutex<Vec<RelayDescriptor>>>,
    devices: Option<Arc<dyn RelayDeviceSource>>,
}

impl FakeChannel {
    fn replies(&self) -> Vec<Value> {
        self.replies.lock().unwrap().clone()
    }
}

impl RelayChannel for FakeChannel {
    fn send(&self, response: Value) -> BoxFuture<Result<(), String>> {
        if self.drop_reply.load(Ordering::SeqCst) {
            (self.callbacks.on_close)();
            return Box::pin(async { Err("fixture_ack_lost".to_string()) });
        }
        self.replies.lock().unwrap().push(response);
        Box::pin(async { Ok(()) })
    }
    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }
    fn revoke_device(&self, device_id: &str) -> BoxFuture<Result<(), String>> {
        self.revoked.lock().unwrap().push(device_id.into());
        Box::pin(async { Ok(()) })
    }
    fn refresh_devices(&self) -> BoxFuture<Result<(), String>> {
        self.refreshes.fetch_add(1, Ordering::SeqCst);
        let devices = self.devices.clone();
        let slot = self.descriptors.clone();
        Box::pin(async move {
            if let Some(devices) = devices {
                *slot.lock().unwrap() = devices.get_devices().await?;
            }
            Ok(())
        })
    }
}

#[derive(Default)]
struct FakeConnector {
    channels: Mutex<Vec<Arc<FakeChannel>>>,
    attempts: AtomicUsize,
    hold: Mutex<Option<tokio::sync::oneshot::Sender<tokio::sync::oneshot::Sender<Arc<FakeChannel>>>>>,
    holding: AtomicBool,
    devices: Mutex<Option<Arc<dyn RelayDeviceSource>>>,
}

impl FakeConnector {
    fn channel(&self, i: usize) -> Arc<FakeChannel> {
        self.channels.lock().unwrap()[i].clone()
    }
    fn count(&self) -> usize {
        self.channels.lock().unwrap().len()
    }
}

fn new_channel(callbacks: RelayCallbacks, devices: Option<Arc<dyn RelayDeviceSource>>, descriptors: Vec<RelayDescriptor>) -> Arc<FakeChannel> {
    Arc::new(FakeChannel {
        callbacks,
        replies: Mutex::new(vec![]),
        closed: AtomicBool::new(false),
        revoked: Mutex::new(vec![]),
        drop_reply: AtomicBool::new(false),
        refreshes: AtomicUsize::new(0),
        descriptors: Arc::new(Mutex::new(descriptors)),
        devices,
    })
}

impl RelayConnector for Shared<FakeConnector> {
    fn connect(&self, callbacks: RelayCallbacks, _signal: AbortSignal) -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        let me = self.clone();
        Box::pin(async move {
            let devices = me.devices.lock().unwrap().clone();
            let descriptors = match &devices {
                Some(d) => d.get_devices().await?,
                None => vec![],
            };
            if me.holding.load(Ordering::SeqCst) {
                // Ignores abort: only the test releases it.
                let (tx, rx) = tokio::sync::oneshot::channel::<Arc<FakeChannel>>();
                let (announce, _) = tokio::sync::oneshot::channel::<()>();
                drop(announce);
                if let Some(h) = me.hold.lock().unwrap().take() {
                    let _ = h.send(tx);
                }
                let late = rx.await.map_err(|_| "never".to_string())?;
                return Ok(late as Arc<dyn RelayChannel>);
            }
            let channel = new_channel(callbacks, devices, descriptors);
            me.channels.lock().unwrap().push(channel.clone());
            Ok(channel as Arc<dyn RelayChannel>)
        })
    }
}

// ---------- fake bridge (dispatcher) ----------

#[derive(Default)]
struct FakeBridge {
    calls: Mutex<Vec<String>>,
    revoked: Mutex<HashSet<String>>,
    used_signatures: Mutex<HashSet<String>>,
}

impl BridgeRequestHandler for Shared<FakeBridge> {
    fn handle(&self, request: RelayHttpRequest, signal: AbortSignal) -> BoxFuture<Result<RelayHttpResponse, String>> {
        let me = self.clone();
        Box::pin(async move {
            let header = |n: &str| request.headers.iter().find(|(k, _)| k == n).map(|(_, v)| v.clone());
            let ok = |status: u16, body: Value, headers: Vec<(String, String)>| Ok(RelayHttpResponse { status, content_type: Some("application/json".into()), headers, body: body.to_string().into_bytes(), after_sent: None });
            let device = header(DEVICE_ID_HEADER);
            let signature = header(DEVICE_SIGNATURE_HEADER);
            let authorized = device.as_ref().is_some_and(|d| !me.revoked.lock().unwrap().contains(d)) && signature.is_some();
            if !authorized {
                return ok(401, json!({"ok": false, "error": "unauthorized"}), vec![]);
            }
            if request.method == "POST" && !me.used_signatures.lock().unwrap().insert(signature.unwrap()) {
                return ok(409, json!({"ok": false, "error": "replay"}), vec![]);
            }
            me.calls.lock().unwrap().push(format!("{} {}", request.method, request.path));
            if request.path.contains("wait=25000") {
                signal.aborted().await;
                return Err("aborted".into());
            }
            let headers = if request.path.contains("/events") {
                vec![("x-codevalanche-long-poll".into(), "1".into()), ("x-codevalanche-latest-seq".into(), "0".into()), ("set-cookie".into(), "private-header-fixture".into())]
            } else {
                vec![]
            };
            ok(200, json!({"ok": true, "runId": "run-fixture", "events": []}), headers)
        })
    }
}

static REQUEST_IDS: AtomicUsize = AtomicUsize::new(0);

fn packet(method: &str, path: &str, body: &str) -> Value {
    let n = REQUEST_IDS.fetch_add(1, Ordering::SeqCst);
    json!({
        "requestId": format!("req-{n}-{}", std::process::id()), "method": method, "path": path,
        "deviceHeaders": {DEVICE_ID_HEADER: "dev_phone", DEVICE_TIMESTAMP_HEADER: "1", DEVICE_SIGNATURE_HEADER: format!("sig-{n}")},
        "bodyBase64": STANDARD.encode(body),
    })
}

struct Fixture {
    runtime: Arc<CompanionOutboundRelayRuntime>,
    port: Arc<FakeConnector>,
    bridge: Arc<FakeBridge>,
}

fn fixture(options: RuntimeOptions) -> Fixture {
    let port = Arc::new(FakeConnector::default());
    let bridge = Arc::new(FakeBridge::default());
    let handler = bridge.clone();
    let factory: DispatcherFactory = Arc::new(move || Arc::new(CompanionRelayAdapter::new(Arc::new(Shared(handler.clone())))) as Arc<dyn RelayDispatcher>);
    let runtime = CompanionOutboundRelayRuntime::new(Arc::new(Shared(port.clone())), factory, options).unwrap();
    Fixture { runtime, port, bridge }
}

fn fast() -> RuntimeOptions {
    RuntimeOptions { reconnect_delay_ms: 10, sleep_check_ms: 0, ..Default::default() }
}

fn calls(f: &Fixture) -> usize {
    f.bridge.calls.lock().unwrap().len()
}

#[tokio::test]
async fn outbound_runtime_is_off_by_default_and_only_delivers_through_its_current_owned_channel() {
    let f = fixture(fast());
    assert_eq!(f.port.attempts.load(Ordering::SeqCst), 0);
    assert_eq!(f.runtime.state().status, "off");
    f.runtime.start().await;
    assert_eq!(f.runtime.state().status, "connected");
    let first = f.port.channel(0);
    (first.callbacks.on_request)(packet("GET", "/mirror/runs", ""));
    until("first reply", || first.replies().len() == 1).await;
    assert_eq!(first.replies()[0]["status"], 200);
    (first.callbacks.on_close)();
    until("reconnect", || f.port.count() == 2).await;
    let count = calls(&f);
    (first.callbacks.on_request)(packet("GET", "/mirror/runs", ""));
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(calls(&f), count);
    assert!(first.closed.load(Ordering::SeqCst));
    assert_eq!(f.runtime.state().queued_writes, 0);
    f.runtime.stop();
}

#[tokio::test]
async fn ack_lost_after_an_actual_companion_write_never_queues_or_retransmits_that_write_on_reconnect() {
    let f = fixture(fast());
    f.runtime.start().await;
    let first = f.port.channel(0);
    first.drop_reply.store(true, Ordering::SeqCst);
    let request = packet("POST", "/companion/runs", &json!({"prompt": "🙂".repeat(40000)}).to_string());
    (first.callbacks.on_request)(request.clone());
    until("reconnect", || f.port.count() == 2).await;
    let count = calls(&f);
    assert!(count > 0);
    let second = f.port.channel(1);
    (second.callbacks.on_request)(request.clone());
    until("409", || second.replies().len() == 1).await;
    assert_eq!(second.replies()[0]["status"], 409);
    assert_eq!(calls(&f), count);
    f.runtime.stop();
    f.runtime.start().await;
    let third = f.port.channel(f.port.count() - 1);
    (third.callbacks.on_request)(request);
    until("409 after re-enable", || third.replies().len() == 1).await;
    assert_eq!(third.replies()[0]["status"], 409);
    assert_eq!(calls(&f), count);
    f.runtime.stop();
}

#[tokio::test]
async fn disconnect_and_disable_cancel_an_actual_long_poll_without_sending_its_late_result_on_a_new_channel() {
    let f = fixture(fast());
    f.runtime.start().await;
    let first = f.port.channel(0);
    (first.callbacks.on_request)(packet("GET", "/mirror/runs/run-fixture/events?wait=25000", ""));
    until("in flight", || f.runtime.state().in_flight == 1 && calls(&f) > 0).await;
    (first.callbacks.on_close)();
    until("settled + reconnected", || f.runtime.state().in_flight == 0 && f.port.count() == 2).await;
    assert!(first.replies().is_empty());
    let second = f.port.channel(1);
    (second.callbacks.on_request)(packet("GET", "/mirror/runs/run-fixture/events?wait=25000", ""));
    until("in flight 2", || f.runtime.state().in_flight == 1).await;
    f.runtime.stop();
    until("settled 2", || f.runtime.state().in_flight == 0).await;
    assert!(second.closed.load(Ordering::SeqCst));
    assert!(second.replies().is_empty());
    assert_eq!(f.runtime.state().status, "off");
}

#[tokio::test]
async fn deassociation_cancels_device_requests_and_old_device_cannot_cause_any_further_harness_read() {
    let f = fixture(fast());
    f.runtime.start().await;
    let channel = f.port.channel(0);
    (channel.callbacks.on_request)(packet("GET", "/mirror/runs/run-fixture/events?wait=25000", ""));
    until("in flight", || f.runtime.state().in_flight == 1 && calls(&f) > 0).await;
    f.bridge.revoked.lock().unwrap().insert("dev_phone".into());
    f.runtime.device_revoked("dev_phone");
    until("cancelled", || f.runtime.state().in_flight == 0).await;
    until("relay revoke", || channel.revoked.lock().unwrap().len() == 1).await;
    assert_eq!(*channel.revoked.lock().unwrap(), vec!["dev_phone".to_string()]);
    let count = calls(&f);
    (channel.callbacks.on_request)(packet("GET", "/mirror/runs", ""));
    until("401", || channel.replies().len() == 1).await;
    assert_eq!(channel.replies()[0]["status"], 401);
    assert_eq!(calls(&f), count);
    f.runtime.stop();
}

#[tokio::test]
async fn capacity_refuses_another_request_without_holding_a_hidden_queue() {
    let f = fixture(RuntimeOptions { max_in_flight: 1, ..fast() });
    f.runtime.start().await;
    let channel = f.port.channel(0);
    (channel.callbacks.on_request)(packet("GET", "/mirror/runs/run-fixture/events?wait=25000", ""));
    until("in flight", || f.runtime.state().in_flight == 1).await;
    (channel.callbacks.on_request)(packet("GET", "/mirror/runs", ""));
    until("503", || channel.replies().len() == 1).await;
    assert_eq!(channel.replies()[0]["status"], 503);
    assert_eq!(f.runtime.state().in_flight, 1);
    assert_eq!(f.runtime.state().queued_writes, 0);
    f.runtime.stop();
}

#[tokio::test]
async fn disable_settles_a_connector_that_ignores_abort_and_closes_any_late_owned_channel() {
    let f = fixture(fast());
    f.port.holding.store(true, Ordering::SeqCst);
    let (hold_tx, hold_rx) = tokio::sync::oneshot::channel();
    *f.port.hold.lock().unwrap() = Some(hold_tx);
    let runtime = f.runtime.clone();
    let opening = tokio::spawn(async move { runtime.start().await });
    let release = hold_rx.await.unwrap();
    f.runtime.stop();
    tokio::time::timeout(Duration::from_millis(100), opening).await.expect("disable did not settle connect").unwrap();
    let callbacks = RelayCallbacks { on_request: Arc::new(|_| panic!("late channel must not deliver")), on_cancel: Arc::new(|_| {}), on_close: Arc::new(|| {}) };
    let late = new_channel(callbacks, None, vec![]);
    release.send(late.clone()).ok().unwrap();
    until("late closed", || late.closed.load(Ordering::SeqCst)).await;
    assert_eq!(f.runtime.state().status, "off");
    assert_eq!(calls(&f), 0);
}

#[tokio::test]
async fn current_channel_cancellation_settles_an_actual_mirror_long_poll_without_cancelling_other_requests() {
    let f = fixture(fast());
    f.runtime.start().await;
    let channel = f.port.channel(0);
    let held = packet("GET", "/mirror/runs/run-fixture/events?wait=25000", "");
    (channel.callbacks.on_request)(held.clone());
    until("in flight", || f.runtime.state().in_flight == 1 && calls(&f) > 0).await;
    (channel.callbacks.on_cancel)(held["requestId"].as_str().unwrap().into());
    until("settled", || f.runtime.state().in_flight == 0).await;
    assert!(channel.replies().is_empty());
    (channel.callbacks.on_request)(packet("GET", "/mirror/runs", ""));
    until("reply", || channel.replies().len() == 1).await;
    assert_eq!(channel.replies()[0]["status"], 200);
    f.runtime.stop();
}

#[tokio::test]
async fn unexpired_request_tombstones_are_never_evicted_to_create_another_execution_slot() {
    let f = fixture(RuntimeOptions { max_seen_requests: 1, ..fast() });
    f.runtime.start().await;
    let channel = f.port.channel(0);
    let first = packet("GET", "/mirror/runs", "");
    (channel.callbacks.on_request)(first.clone());
    until("1", || channel.replies().len() == 1).await;
    let count = calls(&f);
    (channel.callbacks.on_request)(packet("GET", "/mirror/runs", ""));
    until("2", || channel.replies().len() == 2).await;
    assert_eq!(channel.replies()[1]["status"], 503);
    (channel.callbacks.on_request)(first);
    until("3", || channel.replies().len() == 3).await;
    assert_eq!(channel.replies()[2]["status"], 409);
    assert_eq!(calls(&f), count);
    f.runtime.stop();
}

#[tokio::test]
async fn runtime_keeps_actual_bridge_polling_metadata_and_gives_local_refusals_an_empty_closed_map() {
    let f = fixture(fast());
    f.runtime.start().await;
    let channel = f.port.channel(0);
    let request = packet("GET", "/mirror/runs/run-fixture/events?since=0&wait=1", "");
    (channel.callbacks.on_request)(request.clone());
    until("1", || channel.replies().len() == 1).await;
    let answer = &channel.replies()[0];
    assert_eq!(answer["responseHeaders"], json!({"x-codevalanche-long-poll": "1", "x-codevalanche-latest-seq": "0"}));
    assert!(!answer.to_string().contains("private-header-fixture"));
    (channel.callbacks.on_request)(request);
    until("2", || channel.replies().len() == 2).await;
    assert_eq!(channel.replies()[1]["status"], 409);
    assert_eq!(channel.replies()[1]["responseHeaders"], json!({}));
    f.runtime.stop();
}

#[tokio::test]
async fn reconnect_backs_off_and_reports_the_last_error_while_reconnecting() {
    struct Refusing(AtomicUsize);
    impl RelayConnector for Shared<Refusing> {
        fn connect(&self, _c: RelayCallbacks, _s: AbortSignal) -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
            self.0 .0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err("relay_disconnected".to_string()) })
        }
    }
    let refusing = Arc::new(Refusing(AtomicUsize::new(0)));
    let bridge = Arc::new(FakeBridge::default());
    let factory: DispatcherFactory = Arc::new(move || Arc::new(CompanionRelayAdapter::new(Arc::new(Shared(bridge.clone())))) as Arc<dyn RelayDispatcher>);
    let runtime = CompanionOutboundRelayRuntime::new(Arc::new(Shared(refusing.clone())), factory, RuntimeOptions { reconnect_delay_ms: 10, random: Arc::new(|| 0.5), ..Default::default() }).unwrap();
    runtime.start().await;
    let state = runtime.state();
    assert_eq!((state.status, state.last_error), ("reconnecting", Some("companion_relay_disconnected")));
    // Backs off 10, 20, 40, 80 ms: every attempt waits its scheduled delay, none extra.
    until("four retries", || refusing.0.load(Ordering::SeqCst) >= 5).await;
    let attempts = refusing.0.load(Ordering::SeqCst);
    let scheduled = runtime.scheduled_retry_delays();
    assert_eq!(scheduled[..4], [10, 20, 40, 80]);
    assert!(attempts <= scheduled.len() + 1, "one attempt per scheduled retry: {attempts} vs {scheduled:?}");
    runtime.stop();
    assert_eq!(runtime.state().status, "off");
    assert!(CompanionOutboundRelayRuntime::new(Arc::new(Shared(refusing.clone())), Arc::new(|| unreachable!()), RuntimeOptions { reconnect_delay_ms: 5, ..Default::default() }).is_err());
}

// ---------- adapter (outbound-relay.test.mjs) ----------

#[tokio::test]
async fn relay_cannot_choose_an_upstream_url_inject_a_private_header_or_rewrite_path_authentication() {
    let bridge = Arc::new(FakeBridge::default());
    let adapter = CompanionRelayAdapter::new(Arc::new(Shared(bridge.clone())));
    let request = packet("GET", "/mirror/runs", "");
    let mut changed = vec![];
    for (k, v) in [("path", json!("http://127.0.0.1:1/private")), ("path", json!("//foreign/private")), ("path", json!("/a\\b")), ("path", json!("/a#b"))] {
        let mut p = request.clone();
        p[k] = v;
        changed.push(p);
    }
    let mut p = request.clone();
    p["deviceHeaders"]["authorization"] = "Bearer forbidden".into();
    changed.push(p);
    let mut p = request.clone();
    p["target"] = "http://127.0.0.1:1".into();
    changed.push(p);
    let mut p = request.clone();
    p["bodyBase64"] = "aGk=".into(); // GET with a body
    changed.push(p);
    let mut p = request.clone();
    p["bodyBase64"] = "aGl=".into(); // non-canonical base64
    p["method"] = "POST".into();
    changed.push(p);
    for p in changed {
        assert_eq!(adapter.dispatch(p.clone(), AbortSignal::new()).await, Err("companion_relay_request_invalid".to_string()), "{p}");
    }
    assert!(bridge.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn caller_deadline_metadata_is_bounded_and_cannot_change_signed_request_bytes() {
    let bridge = Arc::new(FakeBridge::default());
    let adapter = CompanionRelayAdapter::new(Arc::new(Shared(bridge.clone())));
    let request = packet("GET", "/mirror/runs", "");
    for t in [json!(0), json!(-1), json!(300001), json!("300000"), json!(1.5)] {
        let mut p = request.clone();
        p["timeoutMs"] = t.clone();
        assert_eq!(adapter.dispatch(p, AbortSignal::new()).await, Err("companion_relay_request_invalid".to_string()), "{t}");
    }
    assert!(bridge.calls.lock().unwrap().is_empty());
    for t in [60000, 125000, 300000] {
        let mut p = request.clone();
        p["timeoutMs"] = t.into();
        assert_eq!(adapter.dispatch(p, AbortSignal::new()).await.unwrap()["status"], 200);
    }
}

#[tokio::test]
async fn caller_deadline_keeps_the_bridge_request_alive_then_cancels_exactly_at_its_bounded_deadline() {
    let bridge = Arc::new(FakeBridge::default());
    let adapter = CompanionRelayAdapter::new(Arc::new(Shared(bridge.clone())));
    let mut request = packet("GET", "/mirror/runs/x/events?wait=25000", "");
    request["timeoutMs"] = 300.into();
    let started = std::time::Instant::now();
    let result = adapter.dispatch(request, AbortSignal::new()).await;
    assert_eq!(result, Err("companion_relay_request_timeout".to_string()));
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_millis(300) && elapsed < Duration::from_secs(20), "{elapsed:?}");
}

#[tokio::test]
async fn relay_closure_settles_existing_long_poll_and_prevents_further_bridge_io() {
    let bridge = Arc::new(FakeBridge::default());
    let adapter = Arc::new(CompanionRelayAdapter::new(Arc::new(Shared(bridge.clone()))));
    let a = adapter.clone();
    let pending = tokio::spawn(async move { a.dispatch(packet("GET", "/mirror/runs/x/events?wait=25000", ""), AbortSignal::new()).await });
    tokio::time::sleep(Duration::from_millis(20)).await;
    adapter.close();
    assert_eq!(pending.await.unwrap(), Err("companion_relay_closed".to_string()));
    let count = bridge.calls.lock().unwrap().len();
    assert_eq!(adapter.dispatch(packet("GET", "/mirror/runs", ""), AbortSignal::new()).await, Err("companion_relay_closed".to_string()));
    assert_eq!(bridge.calls.lock().unwrap().len(), count);
}

#[test]
fn pair_requests_carry_no_device_headers_and_posts_get_json_content_headers() {
    let pair = json!({"requestId": "p1", "method": "POST", "path": "/pair", "deviceHeaders": {}, "bodyBase64": STANDARD.encode("{\"nonce\":\"x\"}")});
    let (_, request, timeout) = validate_relay_request(&pair).unwrap();
    assert_eq!(timeout, 300_000);
    assert_eq!(request.headers, vec![("content-type".to_string(), "application/json".to_string()), ("content-length".to_string(), "13".to_string())]);
    let mut partial = pair.clone();
    partial["deviceHeaders"] = json!({DEVICE_ID_HEADER: "dev"});
    assert!(validate_relay_request(&partial).is_err());
}

// ---------- binding (companion-relay-binding.test.mjs) ----------

fn config() -> OwnerRelayConfig {
    OwnerRelayConfig { url: "wss://controlled.invalid/v1/companion-relay/controlled-room".into(), room_id: "controlled-room".into(), host_token: "h".repeat(43) }
}

fn descriptor(epoch: u64) -> RelayDescriptor {
    RelayDescriptor { room_id: "controlled-room".into(), device_id: "dev_phone".into(), epoch, key_kind: KeyKind::Device, secret: "d".repeat(64), expires_at_ms: None }
}

#[derive(Default)]
struct FakeRegistry {
    rows: Mutex<Vec<RelayDescriptor>>,
    reads: AtomicUsize,
    hold: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
}

impl RelayRegistry for Shared<FakeRegistry> {
    fn relay_descriptors(&self, _room: &str) -> BoxFuture<Result<Vec<RelayDescriptor>, String>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        let me = self.clone();
        Box::pin(async move {
            let rows = me.rows.lock().unwrap().clone();
            let hold = me.hold.lock().unwrap().take();
            if let Some(hold) = hold {
                let _ = hold.await;
            }
            Ok(rows)
        })
    }
}

struct FakeStore {
    closed: AtomicBool,
}
impl ReplayStore for FakeStore {
    fn load(&self, _: &str, _: &str, _: u64, _: codevalanche_phone_bridge::relay::crypto::Direction) -> Result<u64, String> {
        Ok(0)
    }
    fn save(&self, _: &str, _: &str, _: u64, _: codevalanche_phone_bridge::relay::crypto::Direction, _: u64) -> Result<(), String> {
        Ok(())
    }
    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct Ports {
    stores: Mutex<Vec<Arc<FakeStore>>>,
    transports: Mutex<Vec<(OwnerRelayConfig, Arc<FakeConnector>, Arc<dyn RelayDeviceSource>)>>,
}

impl ReplayStoreFactory for Shared<Ports> {
    fn open(&self, _path: &std::path::Path) -> Result<Arc<dyn ReplayStore>, String> {
        let store = Arc::new(FakeStore { closed: AtomicBool::new(false) });
        self.stores.lock().unwrap().push(store.clone());
        Ok(store)
    }
}

impl TransportFactory for Shared<Ports> {
    fn create(&self, config: &OwnerRelayConfig, _store: Arc<dyn ReplayStore>, devices: Arc<dyn RelayDeviceSource>) -> Result<Arc<dyn RelayConnector>, String> {
        let connector = Arc::new(FakeConnector::default());
        *connector.devices.lock().unwrap() = Some(devices.clone());
        self.transports.lock().unwrap().push((config.clone(), connector.clone(), devices));
        Ok(Arc::new(Shared(connector)))
    }
}

impl Ports {
    fn channel(&self, transport: usize, i: usize) -> Arc<FakeChannel> {
        self.transports.lock().unwrap()[transport].1.channel(i)
    }
    fn channels(&self) -> usize {
        self.transports.lock().unwrap().iter().map(|t| t.1.count()).sum()
    }
}

struct BindingFixture {
    binding: Arc<CompanionRelayBinding>,
    ports: Arc<Ports>,
    registry: Arc<FakeRegistry>,
    bridge: Arc<FakeBridge>,
}

fn binding_fixture(config: Option<OwnerRelayConfig>) -> BindingFixture {
    let ports = Arc::new(Ports::default());
    let registry = Arc::new(FakeRegistry::default());
    *registry.rows.lock().unwrap() = vec![descriptor(1)];
    let bridge = Arc::new(FakeBridge::default());
    let handler = bridge.clone();
    let binding = CompanionRelayBinding::new(BindingParts {
        config,
        replay_store_path: std::env::temp_dir().join("controlled-relay-counters.sqlite"),
        registry: Arc::new(Shared(registry.clone())),
        dispatchers: Arc::new(move || Arc::new(CompanionRelayAdapter::new(Arc::new(Shared(handler.clone())))) as Arc<dyn RelayDispatcher>),
        transports: Arc::new(Shared(ports.clone())),
        stores: Arc::new(Shared(ports.clone())),
        runtime_options: RuntimeOptions { reconnect_delay_ms: 10, ..Default::default() },
    });
    BindingFixture { binding, ports, registry, bridge }
}

#[tokio::test]
async fn binding_is_default_off_and_missing_config_does_no_registry_store_socket_io() {
    let f = binding_fixture(None);
    assert_eq!(f.binding.state().status, "off");
    assert_eq!(f.binding.start().await.unwrap().status, "unconfigured");
    assert_eq!(f.registry.reads.load(Ordering::SeqCst), 0);
    assert!(f.ports.stores.lock().unwrap().is_empty());
    assert!(f.ports.transports.lock().unwrap().is_empty());
    assert_eq!(bridge_transport_label(true, Some(&f.binding)), "lan");
    f.binding.stop();
}

#[tokio::test]
async fn binding_forwards_paired_requests_without_exposing_private_config() {
    let f = binding_fixture(Some(config()));
    assert!(f.ports.transports.lock().unwrap().is_empty());
    f.binding.start().await.unwrap();
    let channel = f.ports.channel(0, 0);
    (channel.callbacks.on_request)(packet("GET", "/mirror/runs", ""));
    until("reply", || channel.replies().len() == 1).await;
    assert_eq!(channel.replies()[0]["status"], 200);
    let state = serde_json::to_string(&f.binding.state()).unwrap();
    assert!(!state.contains(&"h".repeat(43)) && !state.contains(&"d".repeat(64)));
    assert_eq!(f.ports.transports.lock().unwrap()[0].0.host_token, "h".repeat(43));
    f.binding.stop();
    assert!(channel.closed.load(Ordering::SeqCst));
    assert!(f.ports.stores.lock().unwrap()[0].closed.load(Ordering::SeqCst));
}

#[tokio::test]
async fn committed_private_revocation_cancels_actual_longpoll_fences_old_subscription_and_refreshes_only_explicitly() {
    let f = binding_fixture(Some(config()));
    f.binding.start().await.unwrap();
    let channel = f.ports.channel(0, 0);
    (channel.callbacks.on_request)(packet("GET", "/mirror/runs/controlled-run/events?wait=25000", ""));
    until("in flight", || f.binding.state().in_flight == 1 && !f.bridge.calls.lock().unwrap().is_empty()).await;
    f.bridge.revoked.lock().unwrap().insert("dev_phone".into());
    f.registry.rows.lock().unwrap().clear();
    f.binding.on_registry_event(RegistryEvent::Revoked("dev_phone".into())).await;
    until("cancelled", || f.binding.state().in_flight == 0).await;
    until("revoked", || channel.revoked.lock().unwrap().len() == 1).await;
    assert_eq!(channel.refreshes.load(Ordering::SeqCst), 0);
    f.binding.refresh_registry().await.unwrap();
    assert_eq!(channel.refreshes.load(Ordering::SeqCst), 1);
    assert!(channel.descriptors.lock().unwrap().is_empty());
    f.binding.stop();
    f.binding.on_registry_event(RegistryEvent::Revoked("late-old-event".into())).await;
    assert_eq!(*channel.revoked.lock().unwrap(), vec!["dev_phone".to_string()]);
}

#[tokio::test]
async fn binding_cannot_substitute_sanitized_devices_for_private_descriptors_or_mint_an_epoch() {
    let f = binding_fixture(Some(config()));
    // A sanitized row has no secret: the snapshot is refused, nothing connects.
    *f.registry.rows.lock().unwrap() = vec![RelayDescriptor { secret: String::new(), ..descriptor(1) }];
    f.binding.start().await.unwrap();
    assert_eq!(f.binding.state().status, "reconnecting");
    assert_eq!(f.ports.channels(), 0);
    assert_eq!(f.ports.transports.lock().unwrap().len(), 1);
    f.binding.stop();
    assert!(f.ports.stores.lock().unwrap()[0].closed.load(Ordering::SeqCst));
}

#[tokio::test]
async fn binding_disable_re_enable_retains_request_tombstones_without_reopening_the_same_bridge_request() {
    let f = binding_fixture(Some(config()));
    f.binding.start().await.unwrap();
    let request = packet("GET", "/mirror/runs", "");
    let first = f.ports.channel(0, 0);
    (first.callbacks.on_request)(request.clone());
    until("1", || first.replies().len() == 1).await;
    let count = f.bridge.calls.lock().unwrap().len();
    f.binding.stop();
    f.binding.start().await.unwrap();
    let second = f.ports.channel(1, 0);
    (second.callbacks.on_request)(request);
    until("409", || second.replies().len() == 1).await;
    assert_eq!(second.replies()[0]["status"], 409);
    assert_eq!(f.bridge.calls.lock().unwrap().len(), count);
    assert!(f.ports.stores.lock().unwrap()[0].closed.load(Ordering::SeqCst));
    assert!(!f.ports.stores.lock().unwrap()[1].closed.load(Ordering::SeqCst));
    f.binding.stop();
}

#[tokio::test]
async fn held_private_snapshot_refuses_after_committed_revocation_or_disable_rather_than_publishing_a_stale_key() {
    let f = binding_fixture(Some(config()));
    f.binding.start().await.unwrap();
    let devices = f.ports.transports.lock().unwrap()[0].2.clone();
    assert_eq!(devices.get_devices().await.unwrap().len(), 1);
    let (release, hold) = tokio::sync::oneshot::channel();
    *f.registry.hold.lock().unwrap() = Some(hold);
    let d2 = devices.clone();
    let held = tokio::spawn(async move { d2.get_devices().await });
    until("held", || f.registry.hold.lock().unwrap().is_none()).await;
    f.binding.on_registry_event(RegistryEvent::Revoked("dev_phone".into())).await;
    release.send(()).unwrap();
    assert_eq!(held.await.unwrap(), Err("companion_relay_private_registry_invalid".to_string()));
    f.binding.stop();
    assert_eq!(devices.get_devices().await, Err("companion_relay_private_registry_invalid".to_string()));
}

#[tokio::test]
async fn invalid_fixed_owner_config_refuses_before_opening_store_or_transport() {
    let base = config();
    let variants = [
        OwnerRelayConfig { url: "ws://controlled.invalid/v1/companion-relay/controlled-room".into(), ..base.clone() },
        OwnerRelayConfig { url: format!("{}?token=private", base.url), ..base.clone() },
        OwnerRelayConfig { url: "wss://user:private@controlled.invalid/v1/companion-relay/controlled-room".into(), ..base.clone() },
        OwnerRelayConfig { room_id: "different-room".into(), ..base.clone() },
        OwnerRelayConfig { host_token: "bad".into(), ..base.clone() },
    ];
    for changed in variants {
        let f = binding_fixture(Some(changed));
        assert_eq!(f.binding.start().await.unwrap_err(), "companion_relay_config_invalid");
        assert!(f.ports.stores.lock().unwrap().is_empty());
        assert!(f.ports.transports.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn committed_paired_and_qr_change_events_refresh_private_membership_before_the_host_continues() {
    let f = binding_fixture(Some(config()));
    f.binding.start().await.unwrap();
    let channel = f.ports.channel(0, 0);
    assert_eq!(f.binding.on_registry_event(RegistryEvent::Paired).await, Some(Ok(())));
    assert_eq!(channel.refreshes.load(Ordering::SeqCst), 1);
    f.binding.on_registry_event(RegistryEvent::PairingChanged).await;
    assert_eq!(channel.refreshes.load(Ordering::SeqCst), 2);
    f.binding.stop();
    f.binding.on_registry_event(RegistryEvent::Paired).await;
    assert_eq!(channel.refreshes.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn host_start_reports_lan_relay_only_while_the_relay_is_connected() {
    let f = binding_fixture(Some(config()));
    assert_eq!(bridge_transport_label(true, Some(&f.binding)), "lan");
    f.binding.start().await.unwrap();
    assert_eq!(bridge_transport_label(true, Some(&f.binding)), "lan_relay");
    assert_eq!(bridge_transport_label(false, Some(&f.binding)), "lan", "listener not ready");
    (f.ports.channel(0, 0).callbacks.on_close)();
    assert_eq!(bridge_transport_label(true, Some(&f.binding)), "lan", "dropped connection");
    until("reconnected", || f.binding.is_connected()).await;
    assert_eq!(bridge_transport_label(true, Some(&f.binding)), "lan_relay");
    f.binding.stop();
    assert_eq!(bridge_transport_label(true, Some(&f.binding)), "lan");
    assert_eq!(bridge_transport_label(true, None), "lan");
}

#[test]
fn pair_descriptor_deadlines_are_bounded_and_expired_qr_is_skipped() {
    let now = 1_000_000;
    let pair = |e: u64| RelayDescriptor { device_id: "pair_x".into(), key_kind: KeyKind::Pair, expires_at_ms: Some(e), ..descriptor(1) };
    assert_eq!(validate_descriptors("controlled-room", vec![pair(now + 1000)], now).unwrap().len(), 1);
    assert_eq!(validate_descriptors("controlled-room", vec![pair(now)], now).unwrap().len(), 0);
    assert!(validate_descriptors("controlled-room", vec![pair(now + 300_001)], now).is_err());
    assert!(validate_descriptors("controlled-room", vec![descriptor(1), descriptor(2)], now).is_err(), "duplicate ids");
    assert!(validate_descriptors("controlled-room", vec![RelayDescriptor { expires_at_ms: Some(now + 1), ..descriptor(1) }], now).is_err());
}
