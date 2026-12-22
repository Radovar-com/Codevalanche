//! The PHONE role of the companion relay transport, in Rust
//! (part 3): port of the `role === 'phone'` half of
//! `cloudflare/companion/transport.mjs` plus `requestChannel.mjs`.
//!
//! The desktop role lives in `codevalanche_phone_bridge::relay::transport`;
//! both use that crate's crypto (HKDF route token and AES-GCM frames,
//! fragments, reassembly), its WebSocket client and its replay-store trait.
//! The relay sees only opaque frames; it holds no keys.
//!
//! One socket per key: `authenticate {role:"phone", routeToken, deviceId}` →
//! `ready {role:"phone", roomId, deviceId, epoch, nextSendSequence}`. A
//! request is `{requestId, method, path, deviceHeaders, bodyBase64, timeoutMs}`,
//! fragmented and sealed `phone_to_desktop`, each sequence persisted BEFORE it
//! is sent; a response is reassembled from `desktop_to_phone` frames whose
//! sequence is persisted AFTER it opened and BEFORE it is delivered. A pair
//! key's successful `/pair` is acknowledged with `{kind:"pair.received"}`.
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine as _;
use codevalanche_phone_bridge::relay::crypto::{self, Direction, KeyKind, Reassembler, RelayDescriptor};
use codevalanche_phone_bridge::relay::reconnect::{HEARTBEAT_IDLE_MS, HEARTBEAT_TIMEOUT_MS};
use codevalanche_phone_bridge::relay::stores::ReplayStore;
use codevalanche_phone_bridge::relay::ws::{self, BoxStream, WsMessage, WsWriter};
use serde_json::{json, Map, Value};
use tokio::io::WriteHalf;
use tokio::sync::oneshot;

/// The relay's close code for a socket whose device was replaced or revoked.
pub const CLOSE_REPLACED_OR_REVOKED: u16 = 4001;
/// Connect plus authenticate, as the JS transport's `connectTimer`.
pub const CONNECT_BUDGET: Duration = Duration::from_secs(10);
/// At most this many requests in flight on one socket (`pending.size >= 32`).
const MAX_PENDING: usize = 32;
/// Largest response body accepted (`canonicalBase64(..., 16 MiB)`).
const MAX_RESPONSE_BODY: usize = 16 * 1024 * 1024;
const RESPONSE_HEADERS: [&str; 3] = ["x-codevalanche-fingerprint", "x-codevalanche-long-poll", "x-codevalanche-latest-seq"];

/// Why a relay exchange gave nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RelayError {
    /// No socket, or it closed (network, relay down, heartbeat lost).
    Disconnected,
    /// The relay closed this device's socket with 4001: revoked (or another
    /// holder of the key took it over).
    Revoked,
    /// The relay refused `authenticate` (unknown, inactive or expired key).
    Refused,
    /// No answer in time; the request was cancelled on the desktop (it may
    /// already have acted).
    Timeout,
    /// The request was sent, then the socket ended before the answer: the
    /// other PC may have acted on it.
    NoAnswer,
    /// A frame or reply broke the protocol; the socket is closed.
    Protocol,
    /// Too many requests in flight.
    Capacity,
}

/// One relayed HTTP answer.
#[derive(Clone, Debug, PartialEq)]
pub struct RelayReply {
    pub status: u16,
    pub body: Vec<u8>,
    /// The relayed response headers (only the three the relay allows).
    pub headers: Vec<(String, String)>,
}

type Writer = WsWriter<WriteHalf<BoxStream>>;

struct Shared {
    device: RelayDescriptor,
    replay: Arc<dyn ReplayStore>,
    writer: tokio::sync::Mutex<Writer>,
    next_sequence: AtomicU64,
    pending: Mutex<HashMap<String, oneshot::Sender<Result<Value, RelayError>>>>,
    pair_requests: Mutex<HashSet<String>>,
    closed: AtomicBool,
    ended_by: Mutex<Option<RelayError>>,
    last_inbound: AtomicU64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_ms() -> u64 {
    codevalanche_phone_bridge::audit::now_ms()
}

impl Shared {
    /// Close once; every waiting request learns why.
    fn fail(&self, why: RelayError) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        *lock(&self.ended_by) = Some(why);
        for (_, waiter) in lock(&self.pending).drain() {
            let _ = waiter.send(Err(why));
        }
    }

    /// Seal and send `payload` for `request_id`, one frame per fragment
    /// (a `cancel` and a `pair.received` go whole), the sequence persisted first.
    async fn transmit(&self, request_id: &str, payload: &Value) -> Result<(), RelayError> {
        let parts = match payload.get("kind").and_then(Value::as_str) {
            Some("cancel") | Some("pair.received") => vec![payload.clone()],
            _ => crypto::fragment(payload).map_err(|_| RelayError::Protocol)?,
        };
        let mut writer = self.writer.lock().await;
        for part in parts {
            if self.closed.load(Ordering::SeqCst) {
                return Err(lock(&self.ended_by).unwrap_or(RelayError::Disconnected));
            }
            let sequence = self.next_sequence.load(Ordering::SeqCst);
            let frame = crypto::seal(&self.device, sequence, Direction::PhoneToDesktop, request_id, &part).map_err(|_| RelayError::Protocol)?;
            self.replay
                .save(&self.device.room_id, &self.device.device_id, self.device.epoch, Direction::PhoneToDesktop, sequence)
                .map_err(|_| RelayError::Protocol)?;
            self.next_sequence.store(sequence + 1, Ordering::SeqCst);
            if writer.send_text(&frame.to_string()).await.is_err() {
                self.fail(RelayError::Disconnected);
                return Err(RelayError::Disconnected);
            }
        }
        Ok(())
    }
}

/// An authenticated phone-role socket for one key.
pub struct PhoneRelay {
    shared: Arc<Shared>,
}

impl Drop for PhoneRelay {
    fn drop(&mut self) {
        self.close();
    }
}

/// Is `packet` exactly the reply shape `requestChannel.mjs` accepts?
fn valid_reply(packet: &Value) -> Option<RelayReply> {
    let object = packet.as_object()?;
    let keys: HashSet<&str> = object.keys().map(String::as_str).collect();
    if keys != HashSet::from(["requestId", "status", "contentType", "responseHeaders", "bodyBase64"]) {
        return None;
    }
    let status = object.get("status")?.as_u64().filter(|status| (100..=599).contains(status))?;
    let headers = object.get("responseHeaders")?.as_object()?;
    if headers.iter().any(|(name, value)| !RESPONSE_HEADERS.contains(&name.as_str()) || !value.is_string()) {
        return None;
    }
    let encoded = object.get("bodyBase64")?.as_str()?;
    if encoded.len() > MAX_RESPONSE_BODY.div_ceil(3) * 4 {
        return None;
    }
    let body = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
    let headers = headers.iter().filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned()))).collect();
    (base64::engine::general_purpose::STANDARD.encode(&body) == encoded).then_some(RelayReply { status: status as u16, body, headers })
}

impl PhoneRelay {
    /// Open `url` and authenticate as `device`. `Refused` when the relay
    /// closes the socket instead of answering `ready`.
    /// `dial_origin` is for local fakes only: a loopback `ws://host:port`
    /// dialed instead of the URL's own origin (same path).
    pub async fn connect(url: &str, dial_origin: Option<&str>, device: RelayDescriptor, replay: Arc<dyn ReplayStore>) -> Result<Arc<Self>, RelayError> {
        let parsed = url::Url::parse(url).map_err(|_| RelayError::Protocol)?;
        if parsed.scheme() != "wss" || parsed.path() != format!("/v1/companion-relay/{}", device.room_id) || parsed.query().is_some() || !crypto::is_id(&device.room_id) {
            return Err(RelayError::Protocol);
        }
        // The host's own relay (wss, checked above). A test's fake relay is
        // the only other socket that can be dialled, and only on loopback.
        let dial = match dial_origin {
            None => url.to_owned(),
            Some(origin) => fake_relay_dial(origin, parsed.path())?,
        };
        let credentials = crypto::derive_credentials(&device).map_err(|_| RelayError::Protocol)?;
        let (mut reader, mut writer) = ws::connect(&dial, CONNECT_BUDGET).await.map_err(|_| RelayError::Disconnected)?;
        let hello = json!({ "type": "authenticate", "role": "phone", "routeToken": credentials.route_token, "deviceId": device.device_id });
        writer.send_text(&hello.to_string()).await.map_err(|_| RelayError::Disconnected)?;
        let ready = tokio::time::timeout(CONNECT_BUDGET, async {
            loop {
                match reader.next().await {
                    Ok(Some(WsMessage::Text(text))) => return Ok(text),
                    Ok(Some(_)) => continue,
                    Ok(None) => return Err(RelayError::Refused),
                    Err(_) => return Err(RelayError::Disconnected),
                }
            }
        })
        .await
        .map_err(|_| RelayError::Disconnected)??;
        let ready: Value = serde_json::from_str(&ready).map_err(|_| RelayError::Protocol)?;
        let next = ready.get("nextSendSequence").and_then(Value::as_u64).filter(|next| (1..=crypto::MAX_SAFE_INTEGER).contains(next));
        if ready.get("type") != Some(&json!("ready"))
            || ready.get("role") != Some(&json!("phone"))
            || ready.get("roomId").and_then(Value::as_str) != Some(device.room_id.as_str())
            || ready.get("deviceId").and_then(Value::as_str) != Some(device.device_id.as_str())
            || ready.get("epoch").and_then(Value::as_u64) != Some(device.epoch)
            || next.is_none()
        {
            return Err(RelayError::Protocol);
        }
        let remembered = replay
            .load(&device.room_id, &device.device_id, device.epoch, Direction::PhoneToDesktop)
            .map_err(|_| RelayError::Protocol)?;
        let shared = Arc::new(Shared {
            next_sequence: AtomicU64::new(next.unwrap_or(1).max(remembered + 1)),
            device,
            replay,
            writer: tokio::sync::Mutex::new(writer),
            pending: Mutex::new(HashMap::new()),
            pair_requests: Mutex::new(HashSet::new()),
            closed: AtomicBool::new(false),
            ended_by: Mutex::new(None),
            last_inbound: AtomicU64::new(now_ms()),
        });
        tokio::spawn(read_loop(Arc::clone(&shared), reader));
        tokio::spawn(heartbeat(Arc::downgrade(&shared)));
        Ok(Arc::new(Self { shared }))
    }

    pub fn is_open(&self) -> bool {
        !self.shared.closed.load(Ordering::SeqCst)
    }

    /// Why the socket ended, once it has.
    pub fn ended_by(&self) -> Option<RelayError> {
        *lock(&self.shared.ended_by)
    }

    pub fn close(&self) {
        self.shared.fail(RelayError::Disconnected);
        let shared = Arc::clone(&self.shared);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = shared.writer.lock().await.close().await;
            });
        }
    }

    /// One HTTP request to the bridge on the other PC, through the relay.
    /// `device_headers` are the three signed headers (empty only for a pair
    /// key's `/pair`). A timeout cancels the request on the desktop.
    pub async fn request(
        &self,
        method: &str,
        path: &str,
        device_headers: &[(&str, String)],
        body: &str,
        timeout: Duration,
    ) -> Result<RelayReply, RelayError> {
        let shared = &self.shared;
        if shared.closed.load(Ordering::SeqCst) {
            return Err(lock(&shared.ended_by).unwrap_or(RelayError::Disconnected));
        }
        let request_id = crypto::random_uuid();
        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = lock(&shared.pending);
            if pending.len() >= MAX_PENDING {
                return Err(RelayError::Capacity);
            }
            pending.insert(request_id.clone(), sender);
        }
        let is_pair = shared.device.key_kind == KeyKind::Pair && path == "/pair";
        if is_pair {
            lock(&shared.pair_requests).insert(request_id.clone());
        }
        let headers: Map<String, Value> = device_headers.iter().map(|(name, value)| ((*name).to_owned(), Value::String(value.clone()))).collect();
        let packet = json!({
            "requestId": request_id,
            "method": method,
            "path": path,
            "deviceHeaders": headers,
            "bodyBase64": base64::engine::general_purpose::STANDARD.encode(body.as_bytes()),
            "timeoutMs": timeout.as_millis().clamp(1, 300_000) as u64,
        });
        if let Err(error) = shared.transmit(&request_id, &packet).await {
            lock(&shared.pending).remove(&request_id);
            lock(&shared.pair_requests).remove(&request_id);
            return Err(error);
        }
        let answer = match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(answer)) => answer.map_err(|why| if why == RelayError::Revoked { why } else { RelayError::NoAnswer }),
            Ok(Err(_)) => Err(match lock(&shared.ended_by).unwrap_or(RelayError::Disconnected) {
                RelayError::Revoked => RelayError::Revoked,
                _ => RelayError::NoAnswer,
            }),
            Err(_) => {
                lock(&shared.pending).remove(&request_id);
                let _ = shared.transmit(&request_id, &json!({ "kind": "cancel", "requestId": request_id })).await;
                Err(RelayError::Timeout)
            }
        };
        lock(&shared.pair_requests).remove(&request_id);
        let packet = answer?;
        valid_reply(&packet).ok_or_else(|| {
            shared.fail(RelayError::Protocol);
            RelayError::Protocol
        })
    }
}

/// Every inbound message, in order (the JS `readChain`).
async fn read_loop(shared: Arc<Shared>, mut reader: ws::WsReader<tokio::io::ReadHalf<BoxStream>>) {
    let mut assembly = Reassembler::default();
    loop {
        let message = match reader.next().await {
            Ok(Some(message)) => message,
            Ok(None) => {
                let why = if reader.close_code() == Some(CLOSE_REPLACED_OR_REVOKED) { RelayError::Revoked } else { RelayError::Disconnected };
                shared.fail(why);
                return;
            }
            Err(_) => {
                shared.fail(RelayError::Disconnected);
                return;
            }
        };
        shared.last_inbound.store(now_ms(), Ordering::SeqCst);
        let text = match message {
            WsMessage::Text(text) => text,
            WsMessage::Ping(payload) => {
                let _ = shared.writer.lock().await.send_pong(&payload).await;
                continue;
            }
            _ => continue,
        };
        if text == "pong" {
            continue;
        }
        if let Err(why) = receive(&shared, &mut assembly, &text).await {
            shared.fail(why);
            let _ = shared.writer.lock().await.close().await;
            return;
        }
        if shared.closed.load(Ordering::SeqCst) {
            return;
        }
    }
}

async fn receive(shared: &Shared, assembly: &mut Reassembler, text: &str) -> Result<(), RelayError> {
    if text.len() > 450 * 1024 {
        return Err(RelayError::Protocol);
    }
    let frame: Value = serde_json::from_str(text).map_err(|_| RelayError::Protocol)?;
    let device = &shared.device;
    if frame.get("type") != Some(&json!("opaque"))
        || frame.get("direction") != Some(&json!("desktop_to_phone"))
        || frame.get("deviceId").and_then(Value::as_str) != Some(device.device_id.as_str())
    {
        return Err(RelayError::Protocol);
    }
    let plain = crypto::open(device, &frame).map_err(|_| RelayError::Protocol)?;
    let sequence = frame.get("sequence").and_then(Value::as_u64).ok_or(RelayError::Protocol)?;
    let request_id = frame.get("requestId").and_then(Value::as_str).ok_or(RelayError::Protocol)?.to_owned();
    let seen = shared
        .replay
        .load(&device.room_id, &device.device_id, device.epoch, Direction::DesktopToPhone)
        .map_err(|_| RelayError::Protocol)?;
    if sequence <= seen {
        return Err(RelayError::Protocol);
    }
    shared
        .replay
        .save(&device.room_id, &device.device_id, device.epoch, Direction::DesktopToPhone, sequence)
        .map_err(|_| RelayError::Protocol)?;
    if plain.get("kind").and_then(Value::as_str) == Some("cancel") {
        // Only the desktop receives cancels.
        return Err(RelayError::Protocol);
    }
    let scope = json!([device.device_id, device.epoch, request_id]).to_string();
    let Some(packet) = assembly.accept(&plain, &scope).map_err(|_| RelayError::Protocol)? else { return Ok(()) };
    if packet.get("requestId").and_then(Value::as_str) != Some(request_id.as_str()) || !crypto::is_id(&request_id) {
        return Err(RelayError::Protocol);
    }
    let pair_success = lock(&shared.pair_requests).remove(&request_id) && packet.get("status").and_then(Value::as_u64) == Some(200);
    if pair_success {
        shared.transmit(&request_id, &json!({ "kind": "pair.received", "requestId": request_id })).await?;
    }
    if let Some(waiter) = lock(&shared.pending).remove(&request_id) {
        let _ = waiter.send(Ok(packet));
    }
    Ok(())
}

/// After 20 s with nothing received, ping; nothing within 10 s more = dead.
async fn heartbeat(shared: std::sync::Weak<Shared>) {
    loop {
        let Some(live) = shared.upgrade() else { return };
        if live.closed.load(Ordering::SeqCst) {
            return;
        }
        let idle = now_ms().saturating_sub(live.last_inbound.load(Ordering::SeqCst));
        if idle < HEARTBEAT_IDLE_MS {
            drop(live);
            tokio::time::sleep(Duration::from_millis(HEARTBEAT_IDLE_MS - idle)).await;
            continue;
        }
        let seen = live.last_inbound.load(Ordering::SeqCst);
        if live.writer.lock().await.send_text("ping").await.is_err() {
            live.fail(RelayError::Disconnected);
            return;
        }
        drop(live);
        tokio::time::sleep(Duration::from_millis(HEARTBEAT_TIMEOUT_MS)).await;
        let Some(live) = shared.upgrade() else { return };
        if live.last_inbound.load(Ordering::SeqCst) == seen {
            live.fail(RelayError::Disconnected);
            return;
        }
    }
}

/// A test's fake relay: `ws://` on a loopback address only (127.0.0.0/8 or
/// `[::1]`), the key's own path.
fn fake_relay_dial(origin: &str, path: &str) -> Result<String, RelayError> {
    let dial = format!("{}{}", origin.trim_end_matches('/'), path);
    let target = url::Url::parse(&dial).map_err(|_| RelayError::Protocol)?;
    let loopback = match target.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };
    if target.scheme() != "ws" || !loopback {
        return Err(RelayError::Disconnected);
    }
    Ok(dial)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fake_relay_is_dialled_on_ipv4_or_ipv6_loopback_only() {
        let path = "/v1/companion-relay/room";
        assert_eq!(fake_relay_dial("ws://127.0.0.1:9000", path), Ok(format!("ws://127.0.0.1:9000{path}")));
        assert_eq!(fake_relay_dial("ws://[::1]:9000/", path), Ok(format!("ws://[::1]:9000{path}")));
        for refused in ["ws://[fd00::5]:9000", "ws://192.168.1.20:9000", "ws://relay.example:9000", "wss://127.0.0.1:9000", "ws://[::]:9000"] {
            assert_eq!(fake_relay_dial(refused, path), Err(RelayError::Disconnected), "{refused}");
        }
    }

    #[test]
    fn only_the_exact_reply_shape_is_accepted() {
        let good = json!({ "requestId": "r", "status": 200, "contentType": "application/json", "responseHeaders": {}, "bodyBase64": "e30=" });
        assert_eq!(valid_reply(&good), Some(RelayReply { status: 200, body: b"{}".to_vec(), headers: Vec::new() }));
        let mut extra = good.clone();
        extra["more"] = json!(1);
        assert_eq!(valid_reply(&extra), None);
        let mut header = good.clone();
        header["responseHeaders"] = json!({ "set-cookie": "x" });
        assert_eq!(valid_reply(&header), None, "only the three allowed response headers");
        let mut padded = good.clone();
        padded["bodyBase64"] = json!("e30");
        assert_eq!(valid_reply(&padded), None, "canonical base64 only");
        let mut status = good;
        status["status"] = json!(600);
        assert_eq!(valid_reply(&status), None);
    }
}
