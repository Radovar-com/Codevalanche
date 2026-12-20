//! `companionRelayBinding.mjs` plus the relay part of `host.mjs`: composes the
//! owner config, the private registry snapshot, the replay store and the
//! encrypted transport into one `CompanionOutboundRelayRuntime`. It never mints
//! a device id, epoch, key or pairing authority; descriptors come only from
//! the bridge registry through `RelayRegistry`.
//!
//! The runtime is kept across disable so its request tombstones survive; each
//! enable gets a fresh transport and replay store on the SAME path.

use super::crypto::{is_hex64, is_id, KeyKind, RelayDescriptor, MAX_SAFE_INTEGER};
use super::owner::{self, OwnerRelayConfig};
use super::runtime::{CompanionOutboundRelayRuntime, DispatcherFactory, RelayRuntimeState, RuntimeOptions};
use super::stores::{ReplayStore, SqliteReplayStore};
use super::transport::{CompanionEncryptedTransport, TransportOptions};
use super::{same_channel, AbortSignal, BoxFuture, RelayCallbacks, RelayChannel, RelayConnector, RelayDeviceSource};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};

/// The bridge registry as the relay needs it (part b implements it).
/// `relay_descriptors` is the Node `bridge.state.getRelayDescriptors(roomId)`:
/// current paired devices with their secrets and the live QR, through
/// `RelayEpochs::descriptors`.
pub trait RelayRegistry: Send + Sync {
    fn relay_descriptors(&self, room_id: &str) -> BoxFuture<Result<Vec<RelayDescriptor>, String>>;
}

/// Committed registry events (the Node `subscribeRelayRegistry` kinds).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegistryEvent {
    Revoked(String),
    Paired,
    PairingChanged,
}

/// Opens the transport for one enable. The default opens the real encrypted
/// transport; tests inject fakes.
pub trait TransportFactory: Send + Sync {
    fn create(&self, config: &OwnerRelayConfig, store: Arc<dyn ReplayStore>, devices: Arc<dyn RelayDeviceSource>) -> Result<Arc<dyn RelayConnector>, String>;
}

pub trait ReplayStoreFactory: Send + Sync {
    fn open(&self, path: &Path) -> Result<Arc<dyn ReplayStore>, String>;
}

pub struct DefaultTransportFactory;

impl TransportFactory for DefaultTransportFactory {
    fn create(&self, config: &OwnerRelayConfig, store: Arc<dyn ReplayStore>, devices: Arc<dyn RelayDeviceSource>) -> Result<Arc<dyn RelayConnector>, String> {
        let transport = CompanionEncryptedTransport::new(
            true,
            TransportOptions { url: config.url.clone(), room_id: config.room_id.clone(), host_token: config.host_token.clone(), replay_store: store, devices, dial_override: None, timing: Default::default() },
        )?;
        Ok(Arc::new(transport))
    }
}

pub struct SqliteReplayStoreFactory;

impl ReplayStoreFactory for SqliteReplayStoreFactory {
    fn open(&self, path: &Path) -> Result<Arc<dyn ReplayStore>, String> {
        Ok(Arc::new(SqliteReplayStore::open(path)?))
    }
}

const REGISTRY_INVALID: &str = "companion_relay_private_registry_invalid";

struct Inner {
    status: &'static str,
    runtime: Option<Arc<CompanionOutboundRelayRuntime>>,
    transport: Option<Arc<dyn RelayConnector>>,
    store: Option<Arc<dyn ReplayStore>>,
    channel: Option<Arc<dyn RelayChannel>>,
}

pub struct CompanionRelayBinding {
    me: Weak<CompanionRelayBinding>,
    config: Option<OwnerRelayConfig>,
    replay_store_path: PathBuf,
    registry: Arc<dyn RelayRegistry>,
    dispatchers: DispatcherFactory,
    transports: Arc<dyn TransportFactory>,
    stores: Arc<dyn ReplayStoreFactory>,
    runtime_options: Mutex<Option<RuntimeOptions>>,
    epoch: AtomicU64,
    registry_version: AtomicU64,
    inner: Mutex<Inner>,
}

pub struct BindingParts {
    pub config: Option<OwnerRelayConfig>,
    pub replay_store_path: PathBuf,
    pub registry: Arc<dyn RelayRegistry>,
    pub dispatchers: DispatcherFactory,
    pub transports: Arc<dyn TransportFactory>,
    pub stores: Arc<dyn ReplayStoreFactory>,
    pub runtime_options: RuntimeOptions,
}

/// Validate one fetched snapshot (exact shape, room, unique ids, pair deadlines).
pub fn validate_descriptors(room_id: &str, rows: Vec<RelayDescriptor>, now_ms: u64) -> Result<Vec<RelayDescriptor>, &'static str> {
    if rows.len() > 256 {
        return Err(REGISTRY_INVALID);
    }
    let mut ids = std::collections::HashSet::new();
    let mut out = Vec::new();
    for d in rows {
        let shape = match d.key_kind {
            KeyKind::Pair => d.expires_at_ms.is_some(),
            KeyKind::Device => d.expires_at_ms.is_none(),
        };
        if !shape || d.room_id != room_id || !is_id(&d.device_id) || !ids.insert(d.device_id.clone()) || d.epoch < 1 || d.epoch > MAX_SAFE_INTEGER || !is_hex64(&d.secret) {
            return Err(REGISTRY_INVALID);
        }
        if let Some(expires) = d.expires_at_ms {
            if expires < 1 || expires > now_ms + 300_000 {
                return Err(REGISTRY_INVALID);
            }
            if expires <= now_ms {
                continue;
            }
        }
        out.push(d);
    }
    Ok(out)
}

struct FencedDevices {
    binding: Weak<CompanionRelayBinding>,
    epoch: u64,
}

impl RelayDeviceSource for FencedDevices {
    fn get_devices(&self) -> BoxFuture<Result<Vec<RelayDescriptor>, String>> {
        let binding = self.binding.clone();
        let epoch = self.epoch;
        Box::pin(async move {
            let b = binding.upgrade().ok_or(REGISTRY_INVALID)?;
            let version = b.registry_version.load(Ordering::SeqCst);
            let room = b.config.as_ref().map(|c| c.room_id.clone()).ok_or(REGISTRY_INVALID)?;
            if epoch != b.epoch.load(Ordering::SeqCst) || b.inner.lock().unwrap().store.is_none() {
                return Err(REGISTRY_INVALID.into());
            }
            let rows = b.registry.relay_descriptors(&room).await.map_err(|_| REGISTRY_INVALID)?;
            if epoch != b.epoch.load(Ordering::SeqCst) || version != b.registry_version.load(Ordering::SeqCst) || b.inner.lock().unwrap().store.is_none() {
                return Err(REGISTRY_INVALID.into());
            }
            validate_descriptors(&room, rows, crate::audit::now_ms()).map_err(str::to_string)
        })
    }
}

/// The binding's own connector: tracks the current channel for refreshes.
struct BindingConnector(Weak<CompanionRelayBinding>);

impl RelayConnector for BindingConnector {
    fn connect(&self, callbacks: RelayCallbacks, signal: AbortSignal) -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
        let binding = self.0.clone();
        Box::pin(async move {
            let b = binding.upgrade().ok_or("companion_relay_closed")?;
            let epoch = b.epoch.load(Ordering::SeqCst);
            let transport = b.inner.lock().unwrap().transport.clone().ok_or("companion_relay_closed")?;
            // The binding follows the channel the runtime adopts (a wake
            // replacement may win or lose); a closing channel clears the
            // binding only while it is still the current one.
            let mine: Arc<Mutex<Option<Arc<dyn RelayChannel>>>> = Arc::new(Mutex::new(None));
            let (weak, slot) = (binding.clone(), mine.clone());
            let original_close = callbacks.on_close.clone();
            let wrapped = RelayCallbacks {
                on_close: Arc::new(move || {
                    if let (Some(b), Some(closing)) = (weak.upgrade(), slot.lock().unwrap().clone()) {
                        let mut s = b.inner.lock().unwrap();
                        if s.channel.as_ref().is_some_and(|c| same_channel(c, &closing)) {
                            s.channel = None;
                        }
                    }
                    original_close();
                }),
                ..callbacks
            };
            let channel = transport.connect(wrapped, signal.clone()).await?;
            *mine.lock().unwrap() = Some(channel.clone());
            if epoch != b.epoch.load(Ordering::SeqCst) || signal.is_aborted() {
                channel.close();
                return Err("companion_relay_closed".into());
            }
            Ok(channel)
        })
    }

    fn adopt(&self, channel: Option<Arc<dyn RelayChannel>>) {
        if let Some(b) = self.0.upgrade() {
            b.inner.lock().unwrap().channel = channel;
        }
    }
}

impl CompanionRelayBinding {
    pub fn new(parts: BindingParts) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            config: parts.config,
            replay_store_path: parts.replay_store_path,
            registry: parts.registry,
            dispatchers: parts.dispatchers,
            transports: parts.transports,
            stores: parts.stores,
            runtime_options: Mutex::new(Some(parts.runtime_options)),
            epoch: AtomicU64::new(0),
            registry_version: AtomicU64::new(0),
            inner: Mutex::new(Inner { status: "off", runtime: None, transport: None, store: None, channel: None }),
        })
    }

    pub fn state(&self) -> RelayRuntimeState {
        let s = self.inner.lock().unwrap();
        match (&s.store, &s.runtime) {
            (Some(_), Some(rt)) => rt.state(),
            _ => RelayRuntimeState { enabled: false, status: s.status, connection_epoch: 0, in_flight: 0, queued_writes: 0, last_error: None },
        }
    }

    /// True only while the relay channel is actually connected.
    pub fn is_connected(&self) -> bool {
        self.state().status == "connected"
    }

    fn validate_config(&self) -> Result<&OwnerRelayConfig, &'static str> {
        let c = self.config.as_ref().ok_or("companion_relay_config_invalid")?;
        let token_ok = c.host_token.len() == 43 && c.host_token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        if !is_id(&c.room_id) || !token_ok || !owner::relay_url_ok(&c.url, &c.room_id, false) {
            return Err("companion_relay_config_invalid");
        }
        if !self.replay_store_path.is_absolute() {
            return Err("companion_relay_private_hooks_unavailable");
        }
        Ok(c)
    }

    pub async fn start(&self) -> Result<RelayRuntimeState, &'static str> {
        if self.config.is_none() {
            self.inner.lock().unwrap().status = "unconfigured";
            return Ok(self.state());
        }
        let running = self.inner.lock().unwrap().runtime.clone().filter(|rt| rt.state().enabled);
        if let Some(rt) = running {
            rt.start().await;
            return Ok(self.state());
        }
        let config = self.validate_config()?.clone();
        let epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
        let prepared = (|| {
            let store = self.stores.open(&self.replay_store_path)?;
            self.inner.lock().unwrap().store = Some(store.clone());
            let devices: Arc<dyn RelayDeviceSource> = Arc::new(FencedDevices { binding: self.me.clone(), epoch });
            let transport = self.transports.create(&config, store, devices)?;
            let mut s = self.inner.lock().unwrap();
            s.transport = Some(transport);
            if s.runtime.is_none() {
                let options = self.runtime_options.lock().unwrap().take().unwrap_or_default();
                s.runtime = Some(CompanionOutboundRelayRuntime::new(Arc::new(BindingConnector(self.me.clone())), self.dispatchers.clone(), options).map_err(str::to_string)?);
            }
            Ok::<_, String>(s.runtime.clone().unwrap())
        })();
        match prepared {
            Ok(runtime) => {
                runtime.start().await;
                Ok(self.state())
            }
            Err(_) => {
                self.stop();
                Err("companion_relay_start_failed")
            }
        }
    }

    /// Feed a committed registry event. `Revoked` cancels that device's work
    /// at once; `Paired`/`PairingChanged` refresh relay membership.
    pub async fn on_registry_event(&self, event: RegistryEvent) -> Option<Result<(), &'static str>> {
        let runtime = self.inner.lock().unwrap().runtime.clone();
        let runtime = runtime.filter(|rt| rt.state().enabled)?;
        match event {
            RegistryEvent::Revoked(device_id) if is_id(&device_id) => {
                self.registry_version.fetch_add(1, Ordering::SeqCst);
                runtime.device_revoked(&device_id);
                None
            }
            RegistryEvent::Revoked(_) => None,
            RegistryEvent::Paired | RegistryEvent::PairingChanged => Some(self.refresh_registry().await),
        }
    }

    pub async fn refresh_registry(&self) -> Result<(), &'static str> {
        let epoch = self.epoch.load(Ordering::SeqCst);
        let (enabled, channel) = {
            let s = self.inner.lock().unwrap();
            (s.runtime.as_ref().is_some_and(|rt| rt.state().enabled), s.channel.clone())
        };
        let Some(channel) = channel.filter(|_| enabled) else { return Err("companion_relay_disconnected") };
        self.registry_version.fetch_add(1, Ordering::SeqCst);
        match channel.refresh_devices().await {
            Ok(()) => {
                let same = self.inner.lock().unwrap().channel.as_ref().is_some_and(|c| super::same_channel(c, &channel));
                if epoch != self.epoch.load(Ordering::SeqCst) || !same {
                    Err("companion_relay_disconnected")
                } else {
                    Ok(())
                }
            }
            Err(_) => Err("companion_relay_registry_unavailable"),
        }
    }

    pub fn stop(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        self.registry_version.fetch_add(1, Ordering::SeqCst);
        let (runtime, store) = {
            let mut s = self.inner.lock().unwrap();
            s.transport = None;
            s.channel = None;
            s.status = "off";
            (s.runtime.clone(), s.store.take())
        };
        if let Some(rt) = runtime {
            rt.stop();
        }
        if let Some(store) = store {
            store.close();
        }
    }
}

/// host.mjs: `lan_relay` only while the listener is ready AND the relay is
/// connected; otherwise `lan`.
pub fn bridge_transport_label(listener_ready: bool, binding: Option<&CompanionRelayBinding>) -> &'static str {
    if listener_ready && binding.is_some_and(CompanionRelayBinding::is_connected) {
        "lan_relay"
    } else {
        "lan"
    }
}

/// host.mjs start: provision this desktop's relay room on first start (never
/// rewriting an existing file), then read the owner config. Failures are
/// reported only as fixed codes, never with the token.
pub fn prepare_owner_relay(registry_path: &Path, origin: &str) -> Option<OwnerRelayConfig> {
    if owner::ensure_companion_relay_owner_config(registry_path, origin).is_err() {
        eprintln!("companion_relay_owner_provision_unavailable");
    }
    match owner::read_companion_relay_owner_config(registry_path) {
        Ok(config) => config,
        Err(_) => {
            eprintln!("companion_relay_owner_configuration_unavailable");
            None
        }
    }
}

/// Paths beside the registry, as host.mjs used them.
pub fn relay_epochs_path(registry_path: &Path) -> PathBuf {
    registry_path.parent().unwrap_or(Path::new(".")).join(owner::COMPANION_RELAY_EPOCHS_FILE)
}
pub fn relay_counters_path(registry_path: &Path) -> PathBuf {
    registry_path.parent().unwrap_or(Path::new(".")).join(owner::COMPANION_RELAY_COUNTERS_FILE)
}
