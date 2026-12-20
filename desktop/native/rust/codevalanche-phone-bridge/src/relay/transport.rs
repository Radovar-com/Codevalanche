//! Desktop role of `cloudflare/companion/transport.mjs`: authenticate with the
//! owner host token, enroll the registry's device/QR route hashes, decrypt and
//! reassemble phone requests, encrypt bridge responses, and run the one-shot
//! QR pair reply. No received packet can enroll a device; this channel never
//! retries a send (the runtime owns reconnects).
//!
//! Key currentness is by identity: every key is an `Arc<RelayDescriptor>` and
//! is re-checked with `Arc::ptr_eq` after each await, so a replacement with the
//! same device id cannot authorise old plaintext or inherit an old reply.

use super::crypto::{self, is_hex64, is_id, Direction, KeyKind, Reassembler, RelayDescriptor};
use super::owner::relay_url_ok;
use super::stores::ReplayStore;
use super::ws::{self, WsMessage};
use super::{AbortSignal, BoxFuture, RelayCallbacks, RelayChannel, RelayConnector, RelayDeviceSource};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

const SEND: Direction = Direction::DesktopToPhone;
const RECEIVE: Direction = Direction::PhoneToDesktop;
const MAX_INBOUND_CHARS: usize = 450 * 1024;
const CONTROL_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const PAIR_RECEIPT_TIMEOUT: Duration = Duration::from_secs(8);

type Key = Arc<RelayDescriptor>;

pub struct TransportOptions {
    pub url: String,
    pub room_id: String,
    pub host_token: String,
    pub replay_store: Arc<dyn ReplayStore>,
    pub devices: Arc<dyn RelayDeviceSource>,
    /// Local fakes only: dial this loopback `ws://` URL instead of `url`.
    #[doc(hidden)]
    pub dial_override: Option<String>,
    pub timing: TransportTiming,
}

/// Heartbeat v1.1: ping after `heartbeat_idle_ms` with nothing received;
/// nothing within `heartbeat_timeout_ms` more = dead socket (closed, so the
/// owner reconnects). No wire change.
#[derive(Clone, Copy, Debug)]
pub struct TransportTiming {
    pub heartbeat_idle_ms: u64,
    pub heartbeat_timeout_ms: u64,
}

impl Default for TransportTiming {
    fn default() -> Self {
        Self { heartbeat_idle_ms: super::reconnect::HEARTBEAT_IDLE_MS, heartbeat_timeout_ms: super::reconnect::HEARTBEAT_TIMEOUT_MS }
    }
}

pub struct CompanionEncryptedTransport {
    options: Arc<TransportOptions>,
    enabled: bool,
}

impl CompanionEncryptedTransport {
    pub fn new(enabled: bool, options: TransportOptions) -> Result<Self, String> {
        if !is_id(&options.room_id) || !relay_url_ok(&options.url, &options.room_id, false) {
            return Err("relay_config_invalid".into());
        }
        Ok(Self { options: Arc::new(options), enabled })
    }
}

impl RelayConnector for CompanionEncryptedTransport {
    fn connect(&self, callbacks: RelayCallbacks, signal: AbortSignal) -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
        let options = self.options.clone();
        let enabled = self.enabled;
        Box::pin(async move {
            if !enabled || signal.is_aborted() {
                return Err("relay_off".into());
            }
            let conn = Conn::open(options, callbacks, signal).await?;
            Ok(Arc::new(DesktopChannel(conn)) as Arc<dyn RelayChannel>)
        })
    }
}

struct Accepted {
    key: Key,
    active: AtomicBool,
    sequence: Mutex<Option<u64>>,
    timer: Mutex<Option<JoinHandle<()>>>,
}

struct PairReply {
    key: Key,
    request_id: String,
    packet: Value,
    sequence: Mutex<Option<u64>>,
    accepted: Arc<Accepted>,
    issued_device_id: String,
    device_key: Mutex<Option<Key>>,
    active: AtomicBool,
    received: Mutex<Option<oneshot::Sender<Result<(), String>>>>,
}

impl PairReply {
    fn reject(&self, error: &str) {
        self.active.store(false, Ordering::SeqCst);
        if let Some(tx) = self.received.lock().unwrap().take() {
            let _ = tx.send(Err(error.to_string()));
        }
    }
}

struct Route {
    device_id: String,
    path: String,
    key: Key,
    pair: Option<Arc<Accepted>>,
}

enum Outgoing {
    Text(String),
    Pong(Vec<u8>),
    Close,
}

#[derive(Default)]
struct State {
    closed: bool,
    active: bool,
    keys: HashMap<String, Key>,
    sequences: HashMap<String, u64>,
    routes: HashMap<String, Route>,
    pending_controls: HashMap<String, oneshot::Sender<Value>>,
    pair_replies: HashMap<String, Arc<PairReply>>,
    accepted_pairs: HashMap<String, Arc<Accepted>>,
    consumed_pairs: HashMap<String, Key>,
    staged: Vec<(Value, Key)>,
    staged_bytes: usize,
    send_bytes: usize,
    send_count: usize,
    ready: Option<oneshot::Sender<Value>>,
    tasks: Vec<JoinHandle<()>>,
}

struct Conn {
    options: Arc<TransportOptions>,
    callbacks: RelayCallbacks,
    state: Mutex<State>,
    assembly: Mutex<Reassembler>,
    out: mpsc::UnboundedSender<Outgoing>,
    send_lock: tokio::sync::Mutex<()>,
    closed_once: AtomicBool,
    last_inbound: std::sync::atomic::AtomicU64,
    inbound: std::sync::atomic::AtomicU64,
    probes: Mutex<Vec<oneshot::Sender<bool>>>,
}

fn opt_key_eq(a: Option<&Key>, b: &Key) -> bool {
    a.is_some_and(|a| Arc::ptr_eq(a, b))
}

impl Conn {
    async fn open(options: Arc<TransportOptions>, callbacks: RelayCallbacks, signal: AbortSignal) -> Result<Arc<Conn>, String> {
        let dial = options.dial_override.clone().unwrap_or_else(|| options.url.clone());
        let opening = async {
            let (mut reader, mut writer) = ws::connect(&dial, CONNECT_TIMEOUT).await.map_err(|_| "relay_disconnected".to_string())?;
            let (out, mut out_rx) = mpsc::unbounded_channel::<Outgoing>();
            let (ready_tx, ready_rx) = oneshot::channel();
            let conn = Arc::new(Conn {
                options: options.clone(),
                callbacks: callbacks.clone(),
                state: Mutex::new(State { ready: Some(ready_tx), ..State::default() }),
                assembly: Mutex::new(Reassembler::default()),
                out,
                send_lock: tokio::sync::Mutex::new(()),
                closed_once: AtomicBool::new(false),
                last_inbound: std::sync::atomic::AtomicU64::new(crate::audit::now_ms()),
                inbound: std::sync::atomic::AtomicU64::new(0),
                probes: Mutex::new(Vec::new()),
            });
            // Writer: owns the socket's write half.
            let weak = Arc::downgrade(&conn);
            let writer_task = tokio::spawn(async move {
                while let Some(item) = out_rx.recv().await {
                    let result = match item {
                        Outgoing::Text(text) => writer.send_text(&text).await,
                        Outgoing::Pong(p) => writer.send_pong(&p).await,
                        Outgoing::Close => {
                            let _ = writer.close().await;
                            break;
                        }
                    };
                    if result.is_err() {
                        if let Some(c) = weak.upgrade() {
                            c.fail();
                        }
                        break;
                    }
                }
            });
            // Ordered opaque processing (the Node readChain).
            let (inbound, mut inbound_rx) = mpsc::unbounded_channel::<String>();
            let weak = Arc::downgrade(&conn);
            let processor = tokio::spawn(async move {
                while let Some(message) = inbound_rx.recv().await {
                    let Some(c) = weak.upgrade() else { break };
                    if let Err(_e) = c.receive(message).await {
                        c.fail();
                        break;
                    }
                }
            });
            // Reader: control ACKs are handled at once, never behind decryption.
            let weak = Arc::downgrade(&conn);
            let reader_task = tokio::spawn(async move {
                loop {
                    let next = reader.next().await;
                    let Some(c) = weak.upgrade() else { break };
                    if matches!(next, Ok(Some(_))) {
                        c.saw_inbound();
                    }
                    match next {
                        Ok(Some(WsMessage::Text(text))) => {
                            if c.state.lock().unwrap().closed {
                                break;
                            }
                            let kind = if text.len() <= MAX_INBOUND_CHARS {
                                serde_json::from_str::<Value>(&text).ok().and_then(|v| v.get("type").and_then(Value::as_str).map(str::to_string))
                            } else {
                                None
                            };
                            if matches!(kind.as_deref(), Some("ready" | "registered" | "revoked")) {
                                if c.control_message(&text).is_err() {
                                    c.fail();
                                    break;
                                }
                            } else if inbound.send(text).is_err() {
                                break;
                            }
                        }
                        Ok(Some(WsMessage::Ping(p))) => {
                            let _ = c.out.send(Outgoing::Pong(p));
                        }
                        Ok(Some(WsMessage::Pong(_))) => {}
                        Ok(Some(WsMessage::Binary(_))) | Ok(None) | Err(_) => {
                            c.fail();
                            break;
                        }
                    }
                }
            });
            {
                let mut s = conn.state.lock().unwrap();
                s.tasks.extend([writer_task, processor, reader_task]);
            }
            conn.raw(&json!({ "type": "authenticate", "role": "desktop", "routeToken": options.host_token }))?;
            let ready = ready_rx.await.map_err(|_| "relay_disconnected".to_string())?;
            if conn.state.lock().unwrap().closed
                || ready.get("role").and_then(Value::as_str) != Some("desktop")
                || ready.get("roomId").and_then(Value::as_str) != Some(options.room_id.as_str())
            {
                return Err("relay_ready_invalid".to_string());
            }
            let Some(existing) = ready.get("devices").and_then(Value::as_array).cloned() else {
                return Err("relay_ready_invalid".to_string());
            };
            conn.sync_devices(&existing).await?;
            if conn.state.lock().unwrap().closed {
                return Err("relay_disconnected".to_string());
            }
            Ok::<_, String>(conn)
        };
        let result = tokio::select! {
            r = tokio::time::timeout(CONNECT_TIMEOUT, opening) => r.unwrap_or_else(|_| Err("relay_disconnected".into())),
            _ = signal.aborted() => Err("relay_disconnected".into()),
        };
        let conn = match result {
            Ok(conn) => conn,
            Err(e) => return Err(e),
        };
        // Abort after a successful open closes the channel too.
        let weak = Arc::downgrade(&conn);
        let watcher = tokio::spawn(async move {
            signal.aborted().await;
            if let Some(c) = weak.upgrade() {
                c.fail();
            }
        });
        let weak = Arc::downgrade(&conn);
        let timing = options.timing;
        let ping = tokio::spawn(async move {
            // Heartbeat: ping after the idle window, then expect any inbound
            // frame (the relay edge answers 'pong') within the timeout.
            loop {
                let idle = {
                    let Some(c) = weak.upgrade() else { break };
                    crate::audit::now_ms().saturating_sub(c.last_inbound.load(Ordering::SeqCst))
                };
                if idle < timing.heartbeat_idle_ms {
                    tokio::time::sleep(Duration::from_millis(timing.heartbeat_idle_ms - idle)).await;
                    continue;
                }
                let seen = {
                    let Some(c) = weak.upgrade() else { break };
                    let seen = c.inbound.load(Ordering::SeqCst);
                    if c.raw_text("ping".into()).is_err() {
                        c.fail();
                        break;
                    }
                    seen
                };
                tokio::time::sleep(Duration::from_millis(timing.heartbeat_timeout_ms)).await;
                let Some(c) = weak.upgrade() else { break };
                if c.inbound.load(Ordering::SeqCst) == seen {
                    c.fail();
                    break;
                }
            }
        });
        conn.state.lock().unwrap().tasks.extend([watcher, ping]);
        Ok(conn)
    }

    fn saw_inbound(&self) {
        self.last_inbound.store(crate::audit::now_ms(), Ordering::SeqCst);
        self.inbound.fetch_add(1, Ordering::SeqCst);
        for probe in self.probes.lock().unwrap().drain(..) {
            let _ = probe.send(true);
        }
    }

    /// Wake check: true when this socket answers a ping within `timeout`.
    fn probe(self: &Arc<Self>, timeout: Duration) -> BoxFuture<bool> {
        let me = self.clone();
        Box::pin(async move {
            if me.state.lock().unwrap().closed {
                return false;
            }
            let (tx, rx) = oneshot::channel();
            me.probes.lock().unwrap().push(tx);
            if me.raw_text("ping".into()).is_err() {
                return false;
            }
            let ok = matches!(tokio::time::timeout(timeout, rx).await, Ok(Ok(true)));
            ok && !me.state.lock().unwrap().closed
        })
    }

    fn raw_text(&self, text: String) -> Result<(), String> {
        if self.state.lock().unwrap().closed {
            return Err("relay_disconnected".into());
        }
        self.out.send(Outgoing::Text(text)).map_err(|_| "relay_disconnected".to_string())
    }

    fn raw(&self, packet: &Value) -> Result<(), String> {
        self.raw_text(packet.to_string())
    }

    /// Close everything once and tell the owner (`onClose`).
    fn fail(&self) {
        let (controls, replies, accepted, tasks) = {
            let mut s = self.state.lock().unwrap();
            if s.closed {
                return;
            }
            s.closed = true;
            s.ready = None;
            let controls: Vec<_> = s.pending_controls.drain().collect();
            let replies: Vec<_> = s.pair_replies.drain().map(|(_, r)| r).collect();
            let accepted: Vec<_> = s.accepted_pairs.drain().map(|(_, a)| a).collect();
            s.keys.clear();
            s.routes.clear();
            s.staged.clear();
            s.staged_bytes = 0;
            (controls, replies, accepted, std::mem::take(&mut s.tasks))
        };
        drop(controls);
        for probe in self.probes.lock().unwrap().drain(..) {
            let _ = probe.send(false);
        }
        for reply in replies {
            reply.reject("relay_disconnected");
        }
        for a in accepted {
            a.active.store(false, Ordering::SeqCst);
            if let Some(t) = a.timer.lock().unwrap().take() {
                t.abort();
            }
        }
        self.assembly.lock().unwrap().clear();
        let _ = self.out.send(Outgoing::Close);
        if !self.closed_once.swap(true, Ordering::SeqCst) {
            (self.callbacks.on_close)();
        }
        // Let the writer flush the close frame; stop the rest.
        if !tasks.is_empty() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    for task in tasks {
                        task.abort();
                    }
                });
            } else {
                for task in tasks {
                    task.abort();
                }
            }
        }
    }

    fn control_message(&self, text: &str) -> Result<(), String> {
        let m: Value = serde_json::from_str(text).map_err(|_| "relay_message_invalid")?;
        let mut s = self.state.lock().unwrap();
        if s.closed {
            return Ok(());
        }
        match m.get("type").and_then(Value::as_str) {
            Some("ready") => {
                if let Some(tx) = s.ready.take() {
                    let _ = tx.send(m);
                }
                Ok(())
            }
            _ => {
                let id = m.get("controlId").and_then(Value::as_str).unwrap_or("");
                let tx = s.pending_controls.remove(id).ok_or("relay_unexpected_control")?;
                let _ = tx.send(m);
                Ok(())
            }
        }
    }

    async fn control(self: &Arc<Self>, mut packet: Value) -> Result<Value, String> {
        let control_id = crypto::random_uuid();
        let (tx, rx) = oneshot::channel();
        {
            let mut s = self.state.lock().unwrap();
            if s.closed {
                return Err("relay_disconnected".into());
            }
            s.pending_controls.insert(control_id.clone(), tx);
        }
        packet["controlId"] = control_id.clone().into();
        if self.raw(&packet).is_err() {
            self.fail();
        }
        match tokio::time::timeout(CONTROL_TIMEOUT, rx).await {
            Ok(Ok(m)) => Ok(m),
            Ok(Err(_)) => Err("relay_disconnected".into()),
            Err(_) => {
                self.state.lock().unwrap().pending_controls.remove(&control_id);
                self.fail();
                Err("relay_control_timeout".into())
            }
        }
    }

    fn remembered(&self, d: &RelayDescriptor, direction: Direction) -> Result<u64, String> {
        self.options.replay_store.load(&d.room_id, &d.device_id, d.epoch, direction).map_err(|_| "relay_replay_store_invalid".to_string())
    }

    async fn enroll(self: &Arc<Self>, d: RelayDescriptor) -> Result<(), String> {
        if d.room_id != self.options.room_id {
            return Err("relay_device_room".into());
        }
        let credentials = crypto::derive_credentials(&d).map_err(|e| e.code().to_string())?;
        let mut packet = json!({
            "type": "device.register", "deviceId": d.device_id, "epoch": d.epoch, "keyKind": d.key_kind.as_str(),
            "routeTokenHash": credentials.route_token_hash,
        });
        if d.key_kind == KeyKind::Pair {
            packet["expiresAtMs"] = d.expires_at_ms.map(Value::from).unwrap_or(Value::Null);
        }
        let m = self.control(packet).await?;
        let device = m.get("device").cloned().unwrap_or(Value::Null);
        let next = device.get("nextSendSequence").and_then(Value::as_u64).filter(|n| *n >= 1 && *n <= crypto::MAX_SAFE_INTEGER);
        if m.get("type").and_then(Value::as_str) != Some("registered")
            || device.get("deviceId").and_then(Value::as_str) != Some(d.device_id.as_str())
            || device.get("epoch").and_then(Value::as_u64) != Some(d.epoch)
            || next.is_none()
        {
            return Err("relay_registration_invalid".into());
        }
        let remembered = self.remembered(&d, SEND)?;
        let mut s = self.state.lock().unwrap();
        if s.closed {
            return Err("relay_disconnected".into());
        }
        s.sequences.insert(d.device_id.clone(), next.unwrap().max(remembered + 1));
        s.keys.insert(d.device_id.clone(), Arc::new(d));
        Ok(())
    }

    fn release_accepted(s: &mut State, request_id: &str) {
        if let Some(p) = s.accepted_pairs.remove(request_id) {
            if let Some(t) = p.timer.lock().unwrap().take() {
                t.abort();
            }
            p.active.store(false, Ordering::SeqCst);
        }
    }

    fn current_key(s: &State, d: &Key) -> bool {
        !s.closed && opt_key_eq(s.keys.get(&d.device_id), d)
    }

    fn reply_live(s: &State, reply: &Arc<PairReply>) -> bool {
        !s.closed
            && reply.active.load(Ordering::SeqCst)
            && reply.accepted.active.load(Ordering::SeqCst)
            && reply.device_key.lock().unwrap().as_ref().is_some_and(|k| Self::current_key(s, k))
            && s.pair_replies.get(&reply.key.device_id).is_some_and(|r| Arc::ptr_eq(r, reply))
    }

    async fn transmit(
        self: &Arc<Self>,
        d: Option<Key>,
        request_id: &str,
        payload: &Value,
        cancel: Option<&AbortSignal>,
        pair_reply: Option<Arc<PairReply>>,
    ) -> Result<(), String> {
        let bytes = crate::audit::ordered_json::js_stringify_value(payload).len();
        {
            let mut s = self.state.lock().unwrap();
            if bytes > crypto::MAX_PACKET_BYTES || s.send_count >= 32 || s.send_bytes + bytes > 64 * 1024 * 1024 {
                return Err("relay_send_capacity".into());
            }
            s.send_bytes += bytes;
            s.send_count += 1;
        }
        let result = async {
            let _order = self.send_lock.lock().await;
            let Some(d) = d else { return Err("relay_device_revoked".to_string()) };
            let live = || {
                let s = self.state.lock().unwrap();
                match &pair_reply {
                    Some(reply) => Self::reply_live(&s, reply) && Arc::ptr_eq(&reply.key, &d) && reply.request_id == request_id,
                    None => Self::current_key(&s, &d),
                }
            };
            if !live() {
                return Err("relay_device_revoked".into());
            }
            let kind = payload.get("kind").and_then(Value::as_str);
            let parts = if matches!(kind, Some("cancel" | "pair.received")) {
                vec![payload.clone()]
            } else {
                crypto::fragment(payload).map_err(|e| e.code().to_string())?
            };
            for part in parts {
                if cancel.is_some_and(AbortSignal::is_aborted) {
                    return Err("relay_request_cancelled".into());
                }
                let sequence = match &pair_reply {
                    Some(reply) => *reply.sequence.lock().unwrap(),
                    None => self.state.lock().unwrap().sequences.get(&d.device_id).copied(),
                };
                let Some(sequence) = sequence.filter(|s| *s >= 1) else { return Err("relay_sequence_missing".into()) };
                let frame = crypto::seal(&d, sequence, SEND, request_id, &part).map_err(|e| e.code().to_string())?;
                if !live() {
                    return Err("relay_device_revoked".into());
                }
                self.options.replay_store.save(&d.room_id, &d.device_id, d.epoch, SEND, sequence).map_err(|_| "relay_replay_store_invalid".to_string())?;
                if !live() {
                    return Err("relay_device_revoked".into());
                }
                match &pair_reply {
                    Some(reply) => *reply.sequence.lock().unwrap() = Some(sequence + 1),
                    None => {
                        self.state.lock().unwrap().sequences.insert(d.device_id.clone(), sequence + 1);
                    }
                }
                if cancel.is_some_and(AbortSignal::is_aborted) {
                    return Err("relay_request_cancelled".into());
                }
                self.raw(&frame)?;
            }
            Ok(())
        }
        .await;
        {
            let mut s = self.state.lock().unwrap();
            s.send_bytes -= bytes;
            s.send_count -= 1;
        }
        if let Err(e) = &result {
            if e != "relay_request_cancelled" {
                self.fail();
            }
        }
        result
    }

    fn deliver(self: &Arc<Self>, packet: Value, d: Key) -> Result<(), String> {
        let request_id = packet.get("requestId").and_then(Value::as_str).unwrap_or("").to_string();
        let mut s = self.state.lock().unwrap();
        if !Self::current_key(&s, &d) {
            return Ok(());
        }
        if !s.active {
            let bytes = crate::audit::ordered_json::js_stringify_value(&packet).len();
            if s.staged.len() >= 32 || s.staged_bytes + bytes > 64 * 1024 * 1024 {
                return Err("relay_staging_capacity".into());
            }
            s.staged.push((packet, d));
            s.staged_bytes += bytes;
            return Ok(());
        }
        if s.routes.contains_key(&request_id) {
            drop(s);
            let me = self.clone();
            let body = STANDARD.encode(br#"{"ok":false,"error":"companion_relay_request_already_seen"}"#);
            tokio::spawn(async move {
                let reply = json!({ "requestId": request_id, "status": 409, "contentType": "application/json", "responseHeaders": {}, "bodyBase64": body });
                let _ = me.transmit(Some(d), &request_id, &reply, None, None).await;
            });
            return Ok(());
        }
        if s.routes.len() >= 32 {
            return Err("relay_request_capacity".into());
        }
        let path = packet.get("path").and_then(Value::as_str).unwrap_or("").to_string();
        let mut pair = None;
        if d.key_kind == KeyKind::Pair && packet.get("method").and_then(Value::as_str) == Some("POST") && path == "/pair" {
            let accepted = Arc::new(Accepted {
                key: d.clone(),
                active: AtomicBool::new(true),
                sequence: Mutex::new(s.sequences.get(&d.device_id).copied()),
                timer: Mutex::new(None),
            });
            let now = crate::audit::now_ms() as i64;
            let left = d.expires_at_ms.map(|e| e as i64 - now).unwrap_or(1);
            let timeout = packet.get("timeoutMs").and_then(Value::as_i64).unwrap_or(300_000);
            let lifetime = left.min(timeout).max(1) as u64;
            let me = Arc::downgrade(self);
            let (rid, key, acc) = (request_id.clone(), d.clone(), accepted.clone());
            let timer = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(lifetime)).await;
                if let Some(c) = me.upgrade() {
                    c.pair_expired(&rid, &key, &acc).await;
                }
            });
            *accepted.timer.lock().unwrap() = Some(timer);
            s.accepted_pairs.insert(request_id.clone(), accepted.clone());
            pair = Some(accepted);
        }
        s.routes.insert(request_id, Route { device_id: d.device_id.clone(), path, key: d, pair });
        drop(s);
        (self.callbacks.on_request)(packet);
        Ok(())
    }

    async fn pair_expired(self: &Arc<Self>, request_id: &str, d: &Key, accepted: &Arc<Accepted>) {
        let revoke = {
            let mut s = self.state.lock().unwrap();
            if let Some(p) = s.accepted_pairs.remove(request_id) {
                p.active.store(false, Ordering::SeqCst);
            }
            s.routes.remove(request_id);
            let reply = s.pair_replies.get(&d.device_id).cloned();
            if let Some(reply) = reply.filter(|r| Arc::ptr_eq(&r.accepted, accepted)) {
                reply.reject("relay_pair_request_expired");
            }
            !s.closed
                && !s.keys.contains_key(&d.device_id)
                && !s.accepted_pairs.values().any(|p| p.active.load(Ordering::SeqCst) && Arc::ptr_eq(&p.key, d))
                && !s.pair_replies.contains_key(&d.device_id)
        };
        (self.callbacks.on_cancel)(request_id.to_string());
        if revoke && self.revoke_control(&d.device_id, d.epoch.into()).await.is_err() {
            self.fail();
        }
    }

    async fn receive(self: &Arc<Self>, message: String) -> Result<(), String> {
        if self.state.lock().unwrap().closed || message == "pong" {
            return Ok(());
        }
        if message.len() > MAX_INBOUND_CHARS {
            return Err("relay_message_invalid".into());
        }
        let m: Value = serde_json::from_str(&message).map_err(|_| "relay_message_invalid")?;
        if m.get("type").and_then(Value::as_str) != Some("opaque") || m.get("direction").and_then(Value::as_str) != Some(RECEIVE.as_str()) {
            return Err("relay_message_invalid".into());
        }
        let device_id = m.get("deviceId").and_then(Value::as_str).unwrap_or("").to_string();
        let request_id = m.get("requestId").and_then(Value::as_str).unwrap_or("").to_string();
        let sequence = m.get("sequence").and_then(Value::as_u64).unwrap_or(0);
        let reply = self.state.lock().unwrap().pair_replies.get(&device_id).cloned();
        if let Some(reply) = reply {
            // A consumed QR key authenticates ONLY the receipt of its one reply.
            if !reply.active.load(Ordering::SeqCst) || request_id != reply.request_id || m.get("epoch").and_then(Value::as_u64) != Some(reply.key.epoch) {
                return Ok(());
            }
            let live = || Self::reply_live(&self.state.lock().unwrap(), &reply);
            if !live() {
                return Ok(());
            }
            let receipt = crypto::open(&reply.key, &m).map_err(|e| e.code().to_string())?;
            if !live() {
                return Ok(());
            }
            let previous = self.remembered(&reply.key, RECEIVE)?;
            if !live() {
                return Ok(());
            }
            if sequence <= previous {
                return Err("relay_endpoint_replay".into());
            }
            self.options.replay_store.save(&reply.key.room_id, &reply.key.device_id, reply.key.epoch, RECEIVE, sequence).map_err(|_| "relay_replay_store_invalid")?;
            if !live() {
                return Ok(());
            }
            if receipt.get("kind").and_then(Value::as_str) == Some("pair.received")
                && receipt.get("requestId").and_then(Value::as_str) == Some(reply.request_id.as_str())
                && receipt.as_object().is_some_and(|o| o.len() == 2)
            {
                if let Some(tx) = reply.received.lock().unwrap().take() {
                    let _ = tx.send(Ok(()));
                }
            }
            return Ok(());
        }
        let d = {
            let s = self.state.lock().unwrap();
            match s.keys.get(&device_id) {
                Some(d) => d.clone(),
                None if s.consumed_pairs.contains_key(&device_id) => return Ok(()),
                None => return Err("relay_unknown_device".into()),
            }
        };
        let plain = crypto::open(&d, &m).map_err(|e| e.code().to_string())?;
        let current = || Self::current_key(&self.state.lock().unwrap(), &d);
        if !current() {
            return Ok(());
        }
        if sequence <= self.remembered(&d, RECEIVE)? {
            return Err("relay_endpoint_replay".into());
        }
        if !current() {
            return Ok(());
        }
        self.options.replay_store.save(&d.room_id, &d.device_id, d.epoch, RECEIVE, sequence).map_err(|_| "relay_replay_store_invalid")?;
        if !current() {
            return Ok(());
        }
        if plain.get("kind").and_then(Value::as_str) == Some("cancel") {
            let fields_ok = plain.as_object().is_some_and(|o| o.keys().all(|k| k == "kind" || k == "requestId"));
            if plain.get("requestId").and_then(Value::as_str) != Some(request_id.as_str()) || !fields_ok {
                return Err("relay_cancel_invalid".into());
            }
            {
                let mut s = self.state.lock().unwrap();
                let Some(route) = s.routes.get(&request_id) else { return Ok(()) };
                if !Arc::ptr_eq(&route.key, &d) {
                    return Err("relay_cancel_invalid".into());
                }
                Self::release_accepted(&mut s, &request_id);
                s.routes.remove(&request_id);
            }
            (self.callbacks.on_cancel)(request_id);
            return Ok(());
        }
        let scope = crate::audit::ordered_json::js_stringify_value(&json!([m["deviceId"], m["epoch"], m["requestId"]]));
        let packet = self.assembly.lock().unwrap().accept(&plain, &scope).map_err(|e| e.code().to_string())?;
        let Some(packet) = packet else { return Ok(()) };
        if !current() {
            return Ok(());
        }
        let packet_request = packet.get("requestId").and_then(Value::as_str).unwrap_or("");
        if packet_request != request_id || !is_id(packet_request) {
            return Err("relay_request_mismatch".into());
        }
        let headers = packet.get("deviceHeaders");
        let matches = match d.key_kind {
            KeyKind::Device => headers.and_then(|h| h.get("x-codevalanche-device-id")).and_then(Value::as_str) == Some(device_id.as_str()),
            KeyKind::Pair => {
                packet.get("path").and_then(Value::as_str) == Some("/pair")
                    && headers.map(|h| h.as_object().map(|o| o.is_empty()).unwrap_or(false)).unwrap_or(true)
            }
        };
        if !matches {
            return Err("relay_device_mismatch".into());
        }
        self.deliver(packet, d)
    }

    async fn send_response(self: &Arc<Self>, packet: Value) -> Result<(), String> {
        let request_id = packet.get("requestId").and_then(Value::as_str).unwrap_or("").to_string();
        let route = self.state.lock().unwrap().routes.remove(&request_id).ok_or("relay_response_unknown")?;
        let d = route.key.clone();
        let pair_success = d.key_kind == KeyKind::Pair && route.path == "/pair" && packet.get("status").and_then(Value::as_u64) == Some(200);
        {
            let s = self.state.lock().unwrap();
            let pair_active = route.pair.as_ref().is_some_and(|p| p.active.load(Ordering::SeqCst));
            if !Self::current_key(&s, &d) && !(pair_success && pair_active && opt_key_eq(s.consumed_pairs.get(&d.device_id), &d)) {
                return Err("relay_device_revoked".into());
            }
        }
        if !pair_success {
            let result = self.transmit(Some(d), &request_id, &packet, None, None).await;
            Self::release_accepted(&mut self.state.lock().unwrap(), &request_id);
            return result;
        }
        // The QR bridge created the device; enroll it before the reply leaves.
        let issued: Value = packet
            .get("bodyBase64")
            .and_then(Value::as_str)
            .and_then(|b| STANDARD.decode(b).ok())
            .and_then(|b| String::from_utf8(b).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .ok_or("relay_pair_result_invalid")?;
        let issued_id = issued.get("deviceId").and_then(Value::as_str).unwrap_or("").to_string();
        let issued_secret = issued.get("deviceSecret").and_then(Value::as_str).unwrap_or("").to_string();
        let accepted = route.pair.clone().filter(|p| p.active.load(Ordering::SeqCst));
        let (Some(accepted), true, true) = (accepted, is_id(&issued_id), is_hex64(&issued_secret)) else {
            return Err("relay_pair_result_invalid".into());
        };
        let (tx, rx) = oneshot::channel();
        let reply = {
            let mut s = self.state.lock().unwrap();
            let sequence = s.sequences.get(&d.device_id).copied().or(*accepted.sequence.lock().unwrap());
            let reply = Arc::new(PairReply {
                key: d.clone(),
                request_id: request_id.clone(),
                packet: packet.clone(),
                sequence: Mutex::new(sequence),
                accepted: accepted.clone(),
                issued_device_id: issued_id.clone(),
                device_key: Mutex::new(None),
                active: AtomicBool::new(true),
                received: Mutex::new(Some(tx)),
            });
            s.pair_replies.insert(d.device_id.clone(), reply.clone());
            s.consumed_pairs.insert(d.device_id.clone(), d.clone());
            s.keys.remove(&d.device_id);
            s.sequences.remove(&d.device_id);
            reply
        };
        let cancelled: Vec<String> = {
            let mut s = self.state.lock().unwrap();
            let ids: Vec<String> = s.routes.iter().filter(|(_, r)| Arc::ptr_eq(&r.key, &d)).map(|(id, _)| id.clone()).collect();
            for id in &ids {
                Self::release_accepted(&mut s, id);
                s.routes.remove(id);
            }
            ids
        };
        for id in cancelled {
            (self.callbacks.on_cancel)(id);
        }
        let outcome = async {
            self.sync_devices(&[]).await?;
            let roster = self.options.devices.get_devices().await?;
            let key = {
                let s = self.state.lock().unwrap();
                if !reply.active.load(Ordering::SeqCst) || !reply.accepted.active.load(Ordering::SeqCst) || s.closed {
                    return Err("relay_device_revoked".to_string());
                }
                let member = roster.iter().find(|p| p.device_id == issued_id && p.secret == issued_secret && p.key_kind == KeyKind::Device && p.room_id == d.room_id);
                let key = s.keys.get(&issued_id).cloned();
                match (member, key) {
                    (Some(member), Some(key)) if key.epoch == member.epoch && key.secret == issued_secret => key,
                    _ => return Err("relay_device_revoked".to_string()),
                }
            };
            *reply.device_key.lock().unwrap() = Some(key);
            self.transmit(Some(d.clone()), &request_id, &reply.packet, None, Some(reply.clone())).await?;
            match tokio::time::timeout(PAIR_RECEIPT_TIMEOUT, rx).await {
                Ok(Ok(Ok(()))) => Ok(()),
                Ok(Ok(Err(e))) => Err(e),
                Ok(Err(_)) => Err("relay_disconnected".to_string()),
                Err(_) => Err("relay_pair_receipt_timeout".to_string()),
            }
        }
        .await;
        let closed = {
            let mut s = self.state.lock().unwrap();
            Self::release_accepted(&mut s, &request_id);
            reply.active.store(false, Ordering::SeqCst);
            if s.pair_replies.get(&d.device_id).is_some_and(|r| Arc::ptr_eq(r, &reply)) {
                s.pair_replies.remove(&d.device_id);
            }
            s.closed
        };
        if !closed {
            self.revoke_control(&d.device_id, d.epoch.into()).await?;
        }
        outcome
    }

    async fn revoke_device_inner(self: &Arc<Self>, device_id: String) -> Result<(), String> {
        let (d, cancelled) = {
            let mut s = self.state.lock().unwrap();
            let reply = s.pair_replies.get(&device_id).cloned();
            let retained = s.accepted_pairs.values().find(|p| p.key.device_id == device_id).cloned();
            for p in s.pair_replies.values() {
                if p.key.device_id == device_id || p.issued_device_id == device_id {
                    p.reject("relay_device_revoked");
                }
            }
            let d = s.keys.get(&device_id).cloned().or(reply.map(|r| r.key.clone())).or(retained.map(|r| r.key.clone()));
            s.keys.remove(&device_id);
            s.sequences.remove(&device_id);
            let ids: Vec<String> = s.routes.iter().filter(|(_, r)| r.device_id == device_id).map(|(id, _)| id.clone()).collect();
            for id in &ids {
                Self::release_accepted(&mut s, id);
                s.routes.remove(id);
            }
            (d, ids)
        };
        for id in cancelled {
            (self.callbacks.on_cancel)(id);
        }
        if let Some(d) = d {
            self.revoke_control(&device_id, d.epoch.into()).await?;
        }
        Ok(())
    }

    fn activate_inner(self: &Arc<Self>) {
        let staged = {
            let mut s = self.state.lock().unwrap();
            if s.closed || s.active {
                return;
            }
            s.active = true;
            s.staged_bytes = 0;
            std::mem::take(&mut s.staged)
        };
        for (packet, key) in staged {
            if self.deliver(packet, key).is_err() {
                self.fail();
                return;
            }
        }
    }
}

/// The channel handed to the owner. Dropping it closes the connection.
struct DesktopChannel(Arc<Conn>);

impl Drop for DesktopChannel {
    fn drop(&mut self) {
        self.0.fail();
    }
}

impl RelayChannel for DesktopChannel {
    fn send(&self, response: Value) -> BoxFuture<Result<(), String>> {
        let me = self.0.clone();
        Box::pin(async move { me.send_response(response).await })
    }
    fn close(&self) {
        self.0.fail();
    }
    fn revoke_device(&self, device_id: &str) -> BoxFuture<Result<(), String>> {
        let me = self.0.clone();
        let id = device_id.to_string();
        Box::pin(async move { me.revoke_device_inner(id).await })
    }
    fn refresh_devices(&self) -> BoxFuture<Result<(), String>> {
        let me = self.0.clone();
        Box::pin(async move { me.sync_devices(&[]).await })
    }
    fn activate(&self) {
        self.0.activate_inner();
    }
    fn probe(&self, timeout: Duration) -> Option<BoxFuture<bool>> {
        Some(self.0.probe(timeout))
    }
    fn last_activity_at(&self) -> Option<u64> {
        Some(self.0.last_inbound.load(Ordering::SeqCst))
    }
}

#[path = "device_sync.rs"]
mod device_sync;
