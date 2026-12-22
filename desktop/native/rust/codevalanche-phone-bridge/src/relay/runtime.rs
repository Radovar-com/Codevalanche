//! `outboundRelayRuntime.mjs` (as of opus/reconectare-17d @ 3473aee458):
//! outbound lifecycle only. Forwards original phone packets from the current
//! owned channel to the bridge dispatcher, keeps a 10-minute tombstone per
//! request id (an ACK-lost write never gets a second execution, across
//! reconnects and disable/enable), bounds in-flight work without a hidden
//! queue, reconnects with jittered backoff (1 s..5 min, reset after 30 s
//! stable), and `wake()`s on resume: probe the live socket and, after >= 10 s
//! of silence, race a replacement. A timer firing >= 10 s late means the
//! machine slept and triggers `wake()` by itself.
//! Status: off / connecting / connected / reconnecting.

use super::reconnect::{self, race_reconnect, Clock, Random, RaceWinner, ReconnectBackoff};
use super::{same_channel, AbortSignal, BoxFuture, RelayCallbacks, RelayChannel, RelayConnector, RelayDispatcher};
use crate::registry::live::lock;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;

const REQUEST_MEMORY: Duration = Duration::from_secs(10 * 60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayRuntimeState {
    pub enabled: bool,
    pub status: &'static str,
    pub connection_epoch: u64,
    pub in_flight: usize,
    pub queued_writes: usize,
    pub last_error: Option<&'static str>,
}

pub struct RuntimeOptions {
    /// Backoff base (first retry), 10..=15000 ms. Default 1000.
    pub reconnect_delay_ms: u64,
    pub max_in_flight: usize,
    pub max_pending_bytes: usize,
    pub max_seen_requests: usize,
    /// Sleep detection period; 0 disables. Default 5000.
    pub sleep_check_ms: u64,
    pub random: Random,
    /// Wall clock in ms (backoff stability, idle time, sleep detection).
    pub now: Clock,
}

impl Default for RuntimeOptions {
    fn default() -> Self {
        Self {
            reconnect_delay_ms: reconnect::MIN_DELAY_MS,
            max_in_flight: 32,
            max_pending_bytes: 64 * 1024 * 1024,
            max_seen_requests: 4096,
            sleep_check_ms: 5_000,
            random: reconnect::system_random(),
            now: reconnect::system_clock(),
        }
    }
}

struct Task {
    signal: AbortSignal,
    device_id: Option<String>,
    epoch: u64,
}

struct Inner {
    enabled: bool,
    status: &'static str,
    epoch: u64,
    last_error: Option<&'static str>,
    backoff: ReconnectBackoff,
    channel: Option<Arc<dyn RelayChannel>>,
    dispatcher: Option<Arc<dyn RelayDispatcher>>,
    connect_signal: Option<AbortSignal>,
    retry: Option<JoinHandle<()>>,
    sleep_watch: Option<JoinHandle<()>>,
    tasks: HashMap<String, Task>,
    bytes: usize,
    seen: HashMap<String, Instant>,
    wake_epoch: Option<u64>,
    died_during_wake: bool,
    scheduled: Vec<u64>,
}

pub type DispatcherFactory = Arc<dyn Fn() -> Arc<dyn RelayDispatcher> + Send + Sync>;

/// Which runtime epoch owns a connection's callbacks; `None` while a wake
/// replacement has not won yet.
type Holder = Arc<Mutex<Option<u64>>>;

pub struct CompanionOutboundRelayRuntime {
    me: Weak<CompanionOutboundRelayRuntime>,
    connector: Arc<dyn RelayConnector>,
    dispatcher_factory: DispatcherFactory,
    options: RuntimeOptions,
    inner: Mutex<Inner>,
    waking: AtomicBool,
}

fn refusal(request_id: &str, status: u16, error: &str) -> Value {
    json!({
        "requestId": request_id, "status": status, "contentType": "application/json", "responseHeaders": {},
        "bodyBase64": STANDARD.encode(json!({ "ok": false, "error": error }).to_string()),
    })
}

impl CompanionOutboundRelayRuntime {
    pub fn new(connector: Arc<dyn RelayConnector>, dispatcher_factory: DispatcherFactory, options: RuntimeOptions) -> Result<Arc<Self>, &'static str> {
        if !(10..=15_000).contains(&options.reconnect_delay_ms)
            || !(1..=32).contains(&options.max_in_flight)
            || !(1024..=64 * 1024 * 1024).contains(&options.max_pending_bytes)
            || !(1..=4096).contains(&options.max_seen_requests)
        {
            return Err("companion_relay_runtime_invalid");
        }
        let backoff = Self::backoff_for(&options);
        Ok(Arc::new_cyclic(|me| Self {
            me: me.clone(),
            connector,
            dispatcher_factory,
            inner: Mutex::new(Inner {
                enabled: false,
                status: "off",
                epoch: 0,
                last_error: None,
                backoff,
                channel: None,
                dispatcher: None,
                connect_signal: None,
                retry: None,
                sleep_watch: None,
                tasks: HashMap::new(),
                bytes: 0,
                seen: HashMap::new(),
                wake_epoch: None,
                died_during_wake: false,
                scheduled: Vec::new(),
            }),
            options,
            waking: AtomicBool::new(false),
        }))
    }

    fn backoff_for(options: &RuntimeOptions) -> ReconnectBackoff {
        ReconnectBackoff::new(options.reconnect_delay_ms, reconnect::MAX_DELAY_MS, reconnect::STABLE_RESET_MS, options.random.clone(), options.now.clone())
    }

    pub fn state(&self) -> RelayRuntimeState {
        let s = self.inner.lock().unwrap();
        RelayRuntimeState { enabled: s.enabled, status: s.status, connection_epoch: s.epoch, in_flight: s.tasks.len(), queued_writes: 0, last_error: s.last_error }
    }

    /// The retry delays (ms) this runtime scheduled, oldest first (last 64).
    pub fn scheduled_retry_delays(&self) -> Vec<u64> {
        self.inner.lock().unwrap().scheduled.clone()
    }

    /// Enable and run the first connect attempt to its end.
    pub async fn start(&self) {
        {
            let mut s = self.inner.lock().unwrap();
            if s.enabled {
                return;
            }
            s.dispatcher = Some((self.dispatcher_factory)());
            s.enabled = true;
            s.last_error = None;
            s.backoff = Self::backoff_for(&self.options);
            if let Some(w) = s.sleep_watch.take() {
                w.abort();
            }
            s.sleep_watch = self.watch_sleep();
        }
        self.connect().await;
    }

    /// A timer that fires >= 10 s late means the machine slept: wake.
    fn watch_sleep(&self) -> Option<JoinHandle<()>> {
        let period = self.options.sleep_check_ms;
        if period == 0 {
            return None;
        }
        let me = self.me.clone();
        let now = self.options.now.clone();
        Some(tokio::spawn(async move {
            let mut last = now();
            loop {
                tokio::time::sleep(Duration::from_millis(period)).await;
                let t = now();
                let late = t.saturating_sub(last).saturating_sub(period);
                last = t;
                if late >= reconnect::LONG_SLEEP_MS {
                    let Some(rt) = me.upgrade() else { break };
                    tokio::spawn(async move {
                        rt.wake().await;
                    });
                }
            }
        }))
    }

    fn live(s: &Inner, epoch: u64, channel: &Arc<dyn RelayChannel>) -> bool {
        s.enabled && epoch == s.epoch && s.status == "connected" && s.channel.as_ref().is_some_and(|c| same_channel(c, channel))
    }

    fn adopt(&self, channel: Option<Arc<dyn RelayChannel>>) {
        self.connector.adopt(channel);
    }

    /// Transport callbacks for one connection owned by `holder`.
    fn callbacks(&self, holder: Holder, on_lost: Option<AbortSignal>) -> RelayCallbacks {
        let (me, me2, me3) = (self.me.clone(), self.me.clone(), self.me.clone());
        let (h1, h2, h3) = (holder.clone(), holder.clone(), holder);
        RelayCallbacks {
            on_request: Arc::new(move |packet| {
                let Some(rt) = me.upgrade() else { return };
                let Some(epoch) = *h1.lock().unwrap() else { return };
                let channel = {
                    let s = rt.inner.lock().unwrap();
                    if !s.enabled || epoch != s.epoch {
                        return;
                    }
                    s.channel.clone()
                };
                if let Some(channel) = channel {
                    rt.request(epoch, &channel, packet);
                }
            }),
            on_cancel: Arc::new(move |request_id| {
                let Some(rt) = me2.upgrade() else { return };
                let Some(epoch) = *h2.lock().unwrap() else { return };
                rt.cancel(epoch, &request_id);
            }),
            on_close: Arc::new(move || {
                let Some(rt) = me3.upgrade() else { return };
                let Some(epoch) = *h3.lock().unwrap() else { return };
                {
                    let mut s = rt.inner.lock().unwrap();
                    if epoch != s.epoch {
                        return;
                    }
                    // During a wake race the relay evicting the old socket (the
                    // replacement authenticated) must not tear anything down:
                    // the race decides.
                    if s.wake_epoch == Some(epoch) {
                        s.died_during_wake = true;
                        return;
                    }
                }
                if let Some(signal) = &on_lost {
                    signal.abort();
                }
                rt.lost(epoch);
            }),
        }
    }

    async fn connect(&self) {
        let (epoch, signal) = {
            let mut s = self.inner.lock().unwrap();
            if !s.enabled {
                return;
            }
            if let Some(r) = s.retry.take() {
                r.abort();
            }
            s.epoch += 1;
            let signal = AbortSignal::new();
            s.connect_signal = Some(signal.clone());
            s.status = "connecting";
            (s.epoch, signal)
        };
        let callbacks = self.callbacks(Arc::new(Mutex::new(Some(epoch))), Some(signal.clone()));
        // The connector runs to its own end; a channel that arrives after this
        // attempt was abandoned is closed, never installed.
        let (tx, rx) = tokio::sync::oneshot::channel();
        let opening = self.connector.connect(callbacks, signal.clone());
        tokio::spawn(async move {
            let result = opening.await;
            if let Err(Ok(channel)) = tx.send(result) {
                channel.close();
            }
        });
        let outcome = tokio::select! {
            r = rx => r.unwrap_or_else(|_| Err("companion_relay_disconnected".into())),
            _ = tokio::time::sleep(CONNECT_TIMEOUT) => { signal.abort(); Err("companion_relay_connect_timeout".to_string()) }
            _ = signal.aborted() => Err("companion_relay_disconnected".to_string()),
        };
        match outcome {
            Ok(channel) => {
                let installed = {
                    let mut s = self.inner.lock().unwrap();
                    if !s.enabled || epoch != s.epoch || signal.is_aborted() {
                        false
                    } else {
                        s.channel = Some(channel.clone());
                        s.status = "connected";
                        s.backoff.connected();
                        s.last_error = None;
                        true
                    }
                };
                if installed {
                    self.adopt(Some(channel.clone()));
                    channel.activate();
                } else {
                    channel.close();
                }
            }
            Err(error) => {
                let lose = {
                    let mut s = self.inner.lock().unwrap();
                    if s.enabled && epoch == s.epoch {
                        s.last_error = Some(if error == "companion_relay_connect_timeout" { "companion_relay_connect_timeout" } else { "companion_relay_disconnected" });
                        true
                    } else {
                        false
                    }
                };
                if lose {
                    self.lost(epoch);
                }
            }
        }
    }

    /// Resume from sleep, network change or app focus. A pending retry runs at
    /// once; a live connection is probed, and after >= 10 s of silence a
    /// replacement starts 150 ms later; whichever answers first is kept.
    /// A wake while another wake runs returns the current state at once.
    pub fn wake(&self) -> BoxFuture<RelayRuntimeState> {
        let me = self.me.upgrade();
        Box::pin(async move {
            let Some(me) = me else { return off_state() };
            let (status, enabled) = {
                let s = me.inner.lock().unwrap();
                (s.status, s.enabled)
            };
            if !enabled {
                return me.state();
            }
            if status == "reconnecting" {
                me.connect().await;
                return me.state();
            }
            if status != "connected" || me.waking.swap(true, Ordering::SeqCst) {
                return me.state();
            }
            me.wake_connected().await;
            {
                let mut s = me.inner.lock().unwrap();
                s.wake_epoch = None;
                s.died_during_wake = false;
            }
            me.waking.store(false, Ordering::SeqCst);
            me.state()
        })
    }

    async fn wake_connected(&self) {
        let (epoch, channel) = {
            let s = self.inner.lock().unwrap();
            match &s.channel {
                Some(c) => (s.epoch, c.clone()),
                None => return,
            }
        };
        let Some(probe) = channel.probe(Duration::from_millis(reconnect::PROBE_TIMEOUT_MS)) else { return };
        let idle = (self.options.now)().saturating_sub(channel.last_activity_at().unwrap_or(0));
        let holder: Holder = Arc::new(Mutex::new(None));
        let callbacks = self.callbacks(holder.clone(), None);
        let connector = self.connector.clone();
        let replace = move |signal: AbortSignal| -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
            let opening = connector.connect(callbacks, signal.clone());
            Box::pin(async move {
                let next = opening.await?;
                if signal.is_aborted() {
                    next.close();
                    return Err("companion_relay_closed".into());
                }
                Ok(next)
            })
        };
        {
            let mut s = self.inner.lock().unwrap();
            s.wake_epoch = Some(epoch);
            s.died_during_wake = false;
        }
        let result = race_reconnect(probe, replace, idle, reconnect::LONG_SLEEP_MS, Duration::from_millis(reconnect::REPLACEMENT_DELAY_MS)).await;
        let live = Self::live(&self.inner.lock().unwrap(), epoch, &channel);
        match result {
            Ok(winner) if !live => {
                self.inner.lock().unwrap().wake_epoch = None;
                if let RaceWinner::Replacement(next) = winner {
                    next.close();
                }
            }
            Ok(RaceWinner::Existing) => {
                let died = {
                    let mut s = self.inner.lock().unwrap();
                    s.wake_epoch = None;
                    s.died_during_wake
                };
                if died {
                    self.lost(epoch);
                } else {
                    self.adopt(Some(channel));
                }
            }
            Ok(RaceWinner::Replacement(next)) => {
                {
                    let mut s = self.inner.lock().unwrap();
                    s.wake_epoch = None;
                    s.epoch += 1;
                    *holder.lock().unwrap() = Some(s.epoch);
                    s.channel = Some(next.clone());
                    s.last_error = None;
                    for task in s.tasks.values().filter(|t| t.epoch == epoch) {
                        task.signal.abort();
                    }
                    s.backoff.connected();
                }
                self.adopt(Some(next.clone()));
                channel.close();
                next.activate();
            }
            Err(_) => {
                self.inner.lock().unwrap().wake_epoch = None;
                if live {
                    self.inner.lock().unwrap().last_error = Some("companion_relay_disconnected");
                    self.lost(epoch);
                }
            }
        }
    }

    fn lost(&self, epoch: u64) {
        let channel = {
            let mut s = self.inner.lock().unwrap();
            if epoch != s.epoch {
                return;
            }
            s.epoch += 1;
            if let Some(signal) = s.connect_signal.take() {
                signal.abort();
            }
            for task in s.tasks.values() {
                task.signal.abort();
            }
            let channel = s.channel.take();
            if !s.enabled {
                s.status = "off";
            } else {
                s.status = "reconnecting";
                let delay = s.backoff.next_delay();
                if s.scheduled.len() >= 64 {
                    s.scheduled.remove(0);
                }
                s.scheduled.push(delay);
                let me = self.me.clone();
                s.retry = Some(tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                    if let Some(rt) = me.upgrade() {
                        let enabled = {
                            let mut s = rt.inner.lock().unwrap();
                            // This task is the retry: detach it so connect() does not abort itself.
                            s.retry = None;
                            s.enabled
                        };
                        if enabled {
                            rt.connect().await;
                        }
                    }
                }));
            }
            channel
        };
        self.adopt(None);
        if let Some(channel) = channel {
            channel.close();
        }
    }

    fn send(&self, epoch: u64, channel: &Arc<dyn RelayChannel>, value: Value) {
        if !Self::live(&self.inner.lock().unwrap(), epoch, channel) {
            return;
        }
        // Sending never confirms delivery; a failed send is never resent.
        let sending = channel.send(value);
        let me = self.me.clone();
        let channel = channel.clone();
        tokio::spawn(async move {
            if sending.await.is_err() {
                if let Some(rt) = me.upgrade() {
                    let live = Self::live(&rt.inner.lock().unwrap(), epoch, &channel);
                    if live {
                        rt.lost(epoch);
                    }
                }
            }
        });
    }

    /// [`Self::send`] that hands back the send itself, to wait on.
    fn send_then(&self, epoch: u64, channel: &Arc<dyn RelayChannel>, value: Value) -> Option<BoxFuture<Result<(), String>>> {
        if !Self::live(&lock(&self.inner), epoch, channel) {
            return None;
        }
        Some(channel.send(value))
    }

    fn request(&self, epoch: u64, channel: &Arc<dyn RelayChannel>, input: Value) {
        let Some(request_id) = input.get("requestId").and_then(Value::as_str).filter(|id| super::crypto::is_id(id)).map(str::to_string) else { return };
        let decision = {
            let mut s = self.inner.lock().unwrap();
            if !Self::live(&s, epoch, channel) {
                return;
            }
            let now = Instant::now();
            s.seen.retain(|_, expires| *expires > now);
            if s.seen.contains_key(&request_id) {
                Err(refusal(&request_id, 409, "companion_relay_request_already_seen"))
            } else {
                let bytes = crate::audit::ordered_json::js_stringify_value(&input).len();
                if bytes > 20 * 1024 * 1024 {
                    Err(refusal(&request_id, 400, "companion_relay_request_invalid"))
                } else if s.tasks.len() >= self.options.max_in_flight || s.bytes + bytes > self.options.max_pending_bytes || s.seen.len() >= self.options.max_seen_requests {
                    Err(refusal(&request_id, 503, "companion_relay_busy"))
                } else {
                    // Tombstone BEFORE any bridge call; kept through reconnect/disable.
                    s.seen.insert(request_id.clone(), now + REQUEST_MEMORY);
                    let signal = AbortSignal::new();
                    let device_id = input.pointer("/deviceHeaders/x-codevalanche-device-id").and_then(Value::as_str).map(str::to_string);
                    s.tasks.insert(request_id.clone(), Task { signal: signal.clone(), device_id, epoch });
                    s.bytes += bytes;
                    Ok((signal, bytes, s.dispatcher.clone()))
                }
            }
        };
        let (signal, bytes, dispatcher) = match decision {
            Err(reply) => return self.send(epoch, channel, reply),
            Ok(v) => v,
        };
        let me = self.me.clone();
        let channel = channel.clone();
        tokio::spawn(async move {
            let result = match dispatcher {
                Some(d) => d.dispatch_then(input, signal.clone()).await,
                None => Err("companion_relay_bridge_unavailable".into()),
            };
            let Some(rt) = me.upgrade() else { return };
            if !signal.is_aborted() {
                match result {
                    Ok((answer, None)) => rt.send(epoch, &channel, answer),
                    // An answer whose action waits for it to leave: the
                    // sealed frame is sent first (sent or failed), then fired.
                    Ok((answer, Some(after))) => {
                        if let Some(sending) = rt.send_then(epoch, &channel, answer) {
                            if sending.await.is_err() {
                                let live = Self::live(&lock(&rt.inner), epoch, &channel);
                                if live {
                                    rt.lost(epoch);
                                }
                            }
                        }
                        after.fire();
                    }
                    Err(error) => {
                        if Self::live(&rt.inner.lock().unwrap(), epoch, &channel) {
                            let reply = if error == "companion_relay_request_invalid" {
                                refusal(&request_id, 400, "companion_relay_request_invalid")
                            } else {
                                refusal(&request_id, 502, "companion_relay_bridge_unavailable")
                            };
                            rt.send(epoch, &channel, reply);
                        }
                    }
                }
            }
            let mut s = rt.inner.lock().unwrap();
            if s.tasks.get(&request_id).is_some_and(|t| std::ptr::eq(&*t.signal.0, &*signal.0)) {
                s.tasks.remove(&request_id);
                s.bytes -= bytes;
            }
        });
    }

    fn cancel(&self, epoch: u64, request_id: &str) {
        let s = self.inner.lock().unwrap();
        if epoch == s.epoch && super::crypto::is_id(request_id) {
            if let Some(task) = s.tasks.get(request_id) {
                task.signal.abort();
            }
        }
    }

    /// Reannounce only on the current connection. A concurrent disconnect or
    /// replacement invalidates an acknowledgement from the old socket.
    pub(crate) async fn refresh_connected_devices(&self) -> Result<(), String> {
        let (epoch, channel) = {
            let state = self.inner.lock().map_err(|_| "relay_disconnected")?;
            (state.epoch, state.channel.clone().ok_or("relay_disconnected")?)
        };
        channel.refresh_devices().await?;
        let state = self.inner.lock().map_err(|_| "relay_disconnected")?;
        if !Self::live(&state, epoch, &channel) {
            return Err("relay_disconnected".into());
        }
        Ok(())
    }

    /// The bridge revoked a device: cancel its requests and drop its relay keys.
    pub fn device_revoked(&self, device_id: &str) {
        if device_id.is_empty() {
            return;
        }
        let channel = {
            let s = self.inner.lock().unwrap();
            for task in s.tasks.values().filter(|t| t.device_id.as_deref() == Some(device_id)) {
                task.signal.abort();
            }
            s.channel.clone()
        };
        if let Some(channel) = channel {
            let revoking = channel.revoke_device(device_id);
            tokio::spawn(async move {
                let _ = revoking.await;
            });
        }
    }

    pub fn stop(&self) {
        let (channel, dispatcher) = {
            let mut s = self.inner.lock().unwrap();
            s.enabled = false;
            s.epoch += 1;
            s.status = "off";
            if let Some(r) = s.retry.take() {
                r.abort();
            }
            if let Some(w) = s.sleep_watch.take() {
                w.abort();
            }
            if let Some(signal) = s.connect_signal.take() {
                signal.abort();
            }
            for task in s.tasks.values() {
                task.signal.abort();
            }
            (s.channel.take(), s.dispatcher.take())
        };
        self.adopt(None);
        if let Some(channel) = channel {
            channel.close();
        }
        if let Some(d) = dispatcher {
            d.close();
        }
    }
}

fn off_state() -> RelayRuntimeState {
    RelayRuntimeState { enabled: false, status: "off", connection_epoch: 0, in_flight: 0, queued_writes: 0, last_error: None }
}
