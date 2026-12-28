//! Port of `createWebRemoteService` (webRemoteService.mjs): composes the
//! authority, the protocol and two relay links (the web room, derived from a
//! domain-separated host credential so it never evicts the phone's own desktop
//! connection, and the short-lived pairing room of the code on screen).
//!
//! The relay link itself (encrypted transport, replay counters, reconnect) is
//! part d's; it is reached through [`RelayLink`].
use super::active;
use super::authority::{AccountVerifier, Authority, AuthorityHooks, BrowserRow, OwnerGate, PendingRow, Snapshot};
use super::codec::{b64, fail, BoxFuture, Clock, Fail, Result, Signal};
use super::pairing_code::{self, PairingDevice};
use super::phone_dispatch::WebDispatch;
use super::protocol::{LaneSpec, Protocol, WebDescriptor};
use super::route::PhonePolicy;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

/// The phone link's own relay configuration
/// (`<profile>/mobile-bridge/companion-relay-owner.json`).
#[derive(Clone)]
pub struct RelayConfig {
    pub url: String,
    pub room_id: String,
    pub host_token: String,
}

impl std::fmt::Debug for RelayConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayConfig").field("url", &self.url).field("room_id", &self.room_id).finish_non_exhaustive()
    }
}

/// A key the relay transport must hold for a room.
#[derive(Clone, Debug)]
pub enum RelayDevice {
    Pairing(PairingDevice),
    Web(WebDescriptor),
}

/// Read by the transport whenever it (re)announces its devices.
pub trait DeviceSource: Send + Sync {
    fn devices(&self) -> Vec<RelayDevice>;
}

/// Where decrypted request packets go; the answer is the response packet.
pub trait RelayAdapter: Send + Sync {
    fn dispatch(&self, packet: Value, signal: Option<Signal>) -> BoxFuture<'_, Result<Value>>;
}

/// One outbound relay connection to start.
#[derive(Clone)]
pub struct LinkSpec {
    pub room_id: String,
    pub url: String,
    pub host_token: String,
    /// The replay-counter store (`web-remote-counters.sqlite`) for the web
    /// room; `None` for the pairing room, which shares it in Node.
    pub replay_store: Option<PathBuf>,
}

/// A running relay link (Node's `CompanionOutboundRelayRuntime` + channel).
pub trait RelayChannel: Send + Sync {
    /// `runtime.state.status` (`connecting`, `connected`, ...).
    fn status(&self) -> String;
    /// Whether an open channel exists right now.
    fn connected(&self) -> bool;
    fn device_revoked(&self, request_id: &str);
    /// Re-announces the devices to the relay.
    fn refresh_devices(&self) -> BoxFuture<'_, Result<()>>;
    fn stop(&self);
}

/// Starts relay links (part d implements it over its transport).
pub trait RelayLink: Send + Sync {
    fn start(&self, spec: LinkSpec, adapter: Arc<dyn RelayAdapter>, devices: Arc<dyn DeviceSource>) -> BoxFuture<'_, Result<Arc<dyn RelayChannel>>>;
}

/// What the owner's screen gets from `openPairing`: the code only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    pub code: String,
    pub expires_at: i64,
}

/// What the owner's screen gets from `state`, in Node's key order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct OwnerState {
    pub enabled: bool,
    pub pending: Vec<PendingRow>,
    pub matching: Vec<PendingRow>,
    pub browsers: Vec<BrowserRow>,
    pub relay: String,
}

pub struct ServiceConfig {
    /// `<profile>/web-remote`, absolute.
    pub private_root: Option<PathBuf>,
    pub relay: Option<RelayConfig>,
    pub gate: Arc<dyn OwnerGate>,
    pub verifier: Option<Arc<dyn AccountVerifier>>,
    pub policy: Arc<dyn PhonePolicy>,
    pub dispatch: Arc<dyn WebDispatch>,
    pub link: Arc<dyn RelayLink>,
    pub clock: Arc<dyn Clock>,
}

struct Lane {
    room_id: String,
    channel: Option<Arc<dyn RelayChannel>>,
}

#[derive(Default)]
struct State {
    lifecycle: u64,
    protocol: Option<Arc<Protocol>>,
    runtime: Option<Arc<dyn RelayChannel>>,
    lane: Option<Lane>,
    watchdog: Option<tokio::task::JoinHandle<()>>,
}

struct Inner {
    config: ServiceConfig,
    authority: Arc<Authority>,
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct Service(Arc<Inner>);

struct Hooks(Weak<Inner>);

impl AuthorityHooks for Hooks {
    fn invalidated(&self) {
        if let Some(inner) = self.0.upgrade() {
            Service(inner).stop();
        }
    }
    fn revoked(&self, request_id: &str) {
        if let Some(inner) = self.0.upgrade() {
            let runtime = inner.lock().runtime.clone();
            if let Some(runtime) = runtime {
                runtime.device_revoked(request_id);
            }
        }
    }
}

struct WebAdapter(Weak<Protocol>);
impl RelayAdapter for WebAdapter {
    fn dispatch(&self, packet: Value, signal: Option<Signal>) -> BoxFuture<'_, Result<Value>> {
        Box::pin(async move {
            let Some(protocol) = self.0.upgrade() else { return fail("off") };
            Ok(protocol.handle(&packet, signal.as_ref()).await)
        })
    }
}

struct WebDevices(Weak<Protocol>);
impl DeviceSource for WebDevices {
    fn devices(&self) -> Vec<RelayDevice> {
        self.0.upgrade().map(|p| p.descriptors().into_iter().map(RelayDevice::Web).collect()).unwrap_or_default()
    }
}

/// The pairing room reaches only the protocol's pairing steps.
struct LaneAdapter(Weak<Inner>);
impl RelayAdapter for LaneAdapter {
    fn dispatch(&self, packet: Value, signal: Option<Signal>) -> BoxFuture<'_, Result<Value>> {
        Box::pin(async move {
            let protocol = self.0.upgrade().and_then(|inner| inner.lock().protocol.clone());
            let Some(protocol) = protocol else { return fail("off") };
            Ok(protocol.handle_pairing(&packet, signal.as_ref()).await)
        })
    }
}

struct LaneDevices {
    service: Weak<Inner>,
    room_id: String,
}
impl DeviceSource for LaneDevices {
    fn devices(&self) -> Vec<RelayDevice> {
        let protocol = self.service.upgrade().and_then(|inner| inner.lock().protocol.clone());
        match protocol {
            Some(protocol) if protocol.pairing_room().as_deref() == Some(self.room_id.as_str()) => {
                protocol.pairing_descriptors().into_iter().map(RelayDevice::Pairing).collect()
            }
            _ => Vec::new(),
        }
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn valid_host_token(token: &str) -> bool {
    token.len() == 43 && super::codec::is_id(token)
}

/// The web room's relay URL and host credential, derived from the phone's.
fn web_room(private_root: Option<&Path>, relay: Option<&RelayConfig>) -> Result<(String, String, String)> {
    let configuration = || Fail::web("configuration_required");
    if !private_root.is_some_and(Path::is_absolute) {
        return Err(configuration());
    }
    let relay = relay.filter(|r| valid_host_token(&r.host_token)).ok_or_else(configuration)?;
    let mut url = url::Url::parse(&relay.url).map_err(|_| configuration())?;
    if url.scheme() != "wss"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some_and(|q| !q.is_empty())
        || url.fragment().is_some_and(|f| !f.is_empty())
        || url.path() != format!("/v1/companion-relay/{}", relay.room_id)
    {
        return Err(configuration());
    }
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, relay.host_token.as_bytes());
    let host_token = b64(ring::hmac::sign(&key, b"Codevalanche web remote host v1").as_ref());
    let room_id = pairing_code::derive_room_id(&host_token)?;
    url.set_query(None);
    url.set_fragment(None);
    url.set_path(&format!("/v1/companion-relay/{room_id}"));
    Ok((room_id, url.to_string(), host_token))
}

impl Service {
    pub fn new(config: ServiceConfig) -> Self {
        let authority = Authority::new(Arc::clone(&config.gate), config.verifier.clone(), Arc::clone(&config.policy), Arc::clone(&config.clock));
        let inner = Arc::new(Inner { config, authority, state: Mutex::new(State::default()) });
        inner.authority.set_hooks(Arc::new(Hooks(Arc::downgrade(&inner))));
        Self(inner)
    }

    pub fn authority(&self) -> &Arc<Authority> {
        &self.0.authority
    }

    fn stop_lane(&self) {
        let lane = self.0.lock().lane.take();
        if let Some(channel) = lane.and_then(|l| l.channel) {
            channel.stop();
        }
    }

    async fn start_lane(&self, spec: LaneSpec) -> Result<()> {
        self.stop_lane();
        self.0.lock().lane = Some(Lane { room_id: spec.room_id.clone(), channel: None });
        let adapter = Arc::new(LaneAdapter(Arc::downgrade(&self.0)));
        let devices = Arc::new(LaneDevices { service: Arc::downgrade(&self.0), room_id: spec.room_id.clone() });
        let room_id = spec.room_id.clone();
        let channel = self.0.config.link.start(LinkSpec { room_id: spec.room_id, url: spec.url, host_token: spec.host_token, replay_store: None }, adapter, devices).await?;
        let mut state = self.0.lock();
        match state.lane.as_mut().filter(|lane| lane.room_id == room_id && lane.channel.is_none()) {
            Some(lane) => {
                lane.channel = Some(channel);
                Ok(())
            }
            None => {
                drop(state);
                channel.stop();
                fail("off")
            }
        }
    }

    fn stop(&self) {
        let (watchdog, runtime, protocol) = {
            let mut state = self.0.lock();
            state.lifecycle += 1;
            (state.watchdog.take(), state.runtime.take(), state.protocol.take())
        };
        if let Some(watchdog) = watchdog {
            watchdog.abort();
        }
        self.stop_lane();
        if let Some(runtime) = runtime {
            runtime.stop();
        }
        if let Some(protocol) = protocol {
            protocol.close();
        }
        if let Some(root) = self.0.config.private_root.as_deref().filter(|p| p.is_absolute()) {
            let _ = active::clear_active(root);
        }
    }

    pub async fn enable(&self) -> Result<Snapshot> {
        self.0.authority.set_enabled(true)?;
        let captured = self.0.lock().lifecycle;
        let started = self.start(captured).await;
        if started.is_err() && self.0.lock().lifecycle == captured {
            let _ = self.0.authority.set_enabled(false);
        }
        started?;
        Ok(self.snapshot())
    }

    async fn start(&self, captured: u64) -> Result<()> {
        let config = &self.0.config;
        let (room_id, url, host_token) = web_room(config.private_root.as_deref(), config.relay.as_ref())?;
        let private_root = config.private_root.clone().unwrap_or_default();
        let enabled = self.0.authority.snapshot().enabled;
        if self.0.lock().lifecycle != captured || !enabled {
            return fail("off");
        }
        let protocol = Protocol::new(Arc::clone(&self.0.authority), &room_id, &url, Arc::clone(&config.dispatch));
        self.0.lock().protocol = Some(Arc::clone(&protocol));
        let spec = LinkSpec { room_id, url, host_token, replay_store: Some(private_root.join("web-remote-counters.sqlite")) };
        let runtime = config
            .link
            .start(spec, Arc::new(WebAdapter(Arc::downgrade(&protocol))), Arc::new(WebDevices(Arc::downgrade(&protocol))))
            .await?;
        {
            let mut state = self.0.lock();
            if state.lifecycle != captured {
                drop(state);
                runtime.stop();
                return fail("off");
            }
            state.runtime = Some(Arc::clone(&runtime));
        }
        active::mark_active(&private_root, std::process::id()).map_err(|_| Fail::web("configuration_required"))?;
        let weak = Arc::downgrade(&self.0);
        let watchdog = tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
            loop {
                tick.tick().await;
                let Some(inner) = weak.upgrade() else { return };
                let service = Service(inner);
                service.0.authority.snapshot();
                let protocol = service.0.lock().protocol.clone();
                let room = protocol.as_ref().and_then(|p| {
                    p.descriptors();
                    p.pairing_room()
                });
                let lane_room = service.0.lock().lane.as_ref().map(|l| l.room_id.clone());
                if lane_room.is_some() && lane_room != room {
                    service.stop_lane();
                }
            }
        });
        let mut state = self.0.lock();
        if state.lifecycle == captured {
            state.watchdog = Some(watchdog);
        } else {
            watchdog.abort();
        }
        Ok(())
    }

    pub fn disable(&self) {
        let _ = self.0.authority.set_enabled(false);
    }

    pub fn snapshot(&self) -> Snapshot {
        self.0.authority.snapshot()
    }

    /// `snapshot()` with the relay status, in Node's key order.
    pub fn state(&self) -> Value {
        let snapshot = self.snapshot();
        let relay = self.0.lock().runtime.as_ref().map(|r| r.status()).unwrap_or_else(|| "off".into());
        json!(OwnerState {
            enabled: snapshot.enabled,
            pending: snapshot.pending,
            matching: snapshot.matching,
            browsers: snapshot.browsers,
            relay,
        })
    }

    async fn refresh(&self) -> Result<()> {
        let runtime = self.0.lock().runtime.clone().filter(|r| r.connected());
        let Some(runtime) = runtime.filter(|_| self.0.authority.snapshot().enabled) else { return fail("offline") };
        runtime.refresh_devices().await
    }

    /// Only what the PC shows: the code and when it expires.
    pub async fn open_pairing(&self) -> Result<Invitation> {
        let protocol = self.0.lock().protocol.clone();
        let Some(protocol) = protocol.filter(|_| self.0.authority.snapshot().enabled) else { return fail("off") };
        let captured = self.0.lock().lifecycle;
        let invitation = protocol.open_pairing().await?;
        if self.0.lock().lifecycle != captured {
            return fail("off");
        }
        let room = invitation.lane.room_id.clone();
        self.start_lane(invitation.lane).await?;
        let current = self.0.lock().protocol.clone();
        let current_room = current.and_then(|p| p.pairing_room());
        if self.0.lock().lifecycle != captured || current_room.as_deref() != Some(room.as_str()) {
            return fail("off");
        }
        Ok(Invitation { code: invitation.code, expires_at: invitation.expires_at })
    }

    pub async fn approve(&self, id: &str, code: &str) -> Result<()> {
        self.0.authority.approve(id, code)?;
        // The browser has access from here on. A relay that is reconnecting
        // announces it when it is back, so that is not a failed approval.
        let _ = self.refresh().await;
        Ok(())
    }

    pub fn revoke(&self, id: &str) {
        self.0.authority.revoke(id);
    }

    pub fn deny(&self, id: &str) {
        self.0.authority.deny(id);
    }

    pub fn sign_out_all_browsers(&self) {
        self.0.authority.revoke_all();
        let protocol = self.0.lock().protocol.clone();
        if let Some(protocol) = protocol {
            protocol.close_pairing();
        }
        self.stop_lane();
        let runtime = self.0.lock().runtime.clone().filter(|r| r.connected());
        if let Some(runtime) = runtime {
            tokio::spawn(async move {
                let _ = runtime.refresh_devices().await;
            });
        }
    }

    /// The private protocol (tests and the integrator's diagnostics).
    pub fn protocol(&self) -> Option<Arc<Protocol>> {
        self.0.lock().protocol.clone()
    }
}

/// The owner's commands as the shell's `/api/codevalanche-desktop/web-remote`
/// route calls them (synchronously). Mirrors `native_route_web_remote::WebRemoteService`
/// in desktop/src-tauri; the integrator forwards one to the other.
pub trait OwnerService: Send + Sync {
    /// Starts Web remote; the state, or Node's error code.
    fn enable(&self) -> std::result::Result<Value, String>;
    fn disable(&self);
    /// `{enabled, pending, matching, browsers, relay}`.
    fn state(&self) -> Value;
    /// The code on screen: `{code, expiresAt}`.
    fn open_pairing(&self) -> std::result::Result<Value, String>;
    fn approve(&self, request_id: &str, code: &str) -> std::result::Result<(), String>;
    fn deny(&self, request_id: &str);
    fn revoke(&self, request_id: &str);
    fn sign_out_all_browsers(&self);
}

/// [`Service`] on its own runtime, for a synchronous caller.
pub struct BlockingService {
    service: Service,
    runtime: tokio::runtime::Runtime,
}

impl BlockingService {
    pub fn session_busy(&self) -> bool {
        self.service.0.authority.session_busy()
    }

    pub fn new(config: ServiceConfig) -> std::io::Result<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).thread_name("web-remote").enable_all().build()?;
        let service = {
            let _guard = runtime.enter();
            Service::new(config)
        };
        Ok(Self { service, runtime })
    }

    fn run<T: Send + 'static>(&self, work: impl std::future::Future<Output = T> + Send + 'static) -> Option<T> {
        let (sender, receiver) = std::sync::mpsc::channel();
        self.runtime.spawn(async move {
            let _ = sender.send(work.await);
        });
        receiver.recv().ok()
    }
}

impl OwnerService for BlockingService {
    fn enable(&self) -> std::result::Result<Value, String> {
        let service = self.service.clone();
        match self.run(async move { service.enable().await.map(|_| service.state()) }) {
            Some(Ok(state)) => Ok(state),
            Some(Err(error)) => Err(error.0),
            None => Err("web_remote_unavailable".into()),
        }
    }
    fn disable(&self) {
        let _guard = self.runtime.enter();
        self.service.disable();
    }
    fn state(&self) -> Value {
        let _guard = self.runtime.enter();
        self.service.state()
    }
    fn open_pairing(&self) -> std::result::Result<Value, String> {
        let service = self.service.clone();
        match self.run(async move { service.open_pairing().await }) {
            Some(Ok(invitation)) => Ok(json!(invitation)),
            Some(Err(error)) => Err(error.0),
            None => Err("web_remote_unavailable".into()),
        }
    }
    fn approve(&self, request_id: &str, code: &str) -> std::result::Result<(), String> {
        let service = self.service.clone();
        let (id, code) = (request_id.to_owned(), code.to_owned());
        match self.run(async move { service.approve(&id, &code).await }) {
            Some(result) => result.map_err(|e| e.0),
            None => Err("web_remote_unavailable".into()),
        }
    }
    fn deny(&self, request_id: &str) {
        let _guard = self.runtime.enter();
        self.service.deny(request_id);
    }
    fn revoke(&self, request_id: &str) {
        let _guard = self.runtime.enter();
        self.service.revoke(request_id);
    }
    fn sign_out_all_browsers(&self) {
        let _guard = self.runtime.enter();
        self.service.sign_out_all_browsers();
    }
}
