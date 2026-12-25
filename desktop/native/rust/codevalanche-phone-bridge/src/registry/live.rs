//! The live registry: the one in-memory authority every signed request is
//! checked against, plus the open pairing window. Port of the registry state
//! inside `createBridge` (`desktop/bridge/server.mjs`), with the device
//! management of opus/dispozitive-17d (rename, revoke all, end the revoked
//! device's open connections).
//!
//! Threads: every method is synchronous and thread-safe. Writes are
//! serialized (Node's `enqueueRegistryMutation`) and do blocking file I/O, so
//! call them from a blocking context (`tokio::task::spawn_blocking`). Reads
//! never wait for a write: they see the last committed registry. Durability is
//! the commit point: memory changes only after the file holds the change.
//! The opportunistic `lastSeenAt` and platform saves run on a short-lived
//! background thread each ([`BridgeDevices::wait_for_background_saves`]).
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex, MutexGuard, PoisonError,
    },
};

use serde_json::{json, Value};

use super::hooks::{
    AuditFields, Clock, DeviceAudit, DeviceConnections, Entropy, Logger, OsEntropy, RegistryEvent, RegistryObserver,
    RegistrySaver, RelayDescriptor, RelayDeviceKey, RelayEpochs, RelayPendingKey,
};
use super::platform::DevicePlatform;
use super::record::{
    approve_device, normalize_device_rename, rename_device, revoke_device, stamp_device_platform, touch_device, PublicDevice, Registry,
    LAST_SEEN_PERSIST_INTERVAL_MS,
};
use super::store::{keep_damaged_registry, read_device_registry, save_device_registry, RegistryFile};
use crate::pairing::code::{mint_pairing_code, PendingPairing, PendingPairingSecrets, MAX_PAIRING_FAILURES_PER_CODE};

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The audit `decision` of a device that removed itself.
pub const DEVICE_SELF_REVOKE_DECISION: &str = "bySelf";

/// What the registry is built from. Only `registry_path` is required.
pub struct BridgeDevicesConfig {
    pub registry_path: PathBuf,
    pub clock: Clock,
    pub entropy: Arc<dyn Entropy>,
    pub log: Logger,
    /// Defaults to [`save_device_registry`].
    pub saver: Option<RegistrySaver>,
    pub relay_epochs: Option<Arc<dyn RelayEpochs>>,
    pub audit: Option<Arc<dyn DeviceAudit>>,
    pub connections: Option<Arc<dyn DeviceConnections>>,
}

impl BridgeDevicesConfig {
    pub fn new(registry_path: impl Into<PathBuf>) -> Self {
        Self {
            registry_path: registry_path.into(),
            clock: Arc::new(|| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|elapsed| elapsed.as_millis() as i64)
                    .unwrap_or(0)
            }),
            entropy: Arc::new(OsEntropy),
            log: Arc::new(|_, _| {}),
            saver: None,
            relay_epochs: None,
            audit: None,
            connections: None,
        }
    }
}

/// A registry write that did not reach the disk. Memory is unchanged.
#[derive(Debug)]
pub struct RegistryWriteError(pub std::io::Error);

impl std::fmt::Display for RegistryWriteError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "device registry write failed: {}", self.0)
    }
}

impl std::error::Error for RegistryWriteError {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RevokeOutcome {
    Revoked { device_count: usize },
    NotFound,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RevokeAllOutcome {
    pub device_count: usize,
    pub revoked_device_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ApproveOutcome {
    /// The device may now use every route a phone may use.
    Approved,
    NotFound,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RenameOutcome {
    Renamed { name: String },
    NameInvalid,
    NotFound,
}

pub(crate) struct LiveState {
    pub(crate) registry: Registry,
    /// deviceId → the `lastSeenAt` the FILE holds, not the one memory holds.
    pub(crate) persisted_last_seen: HashMap<String, f64>,
    /// User-Agent platform stamps already tried: one save each per process.
    pub(crate) platform_stamps_tried: HashSet<(String, DevicePlatform)>,
    pub(crate) pending: Option<PendingPairing>,
    pub(crate) pairing_failures: u32,
}

impl LiveState {
    /// Every successful registry write is a commit point for the throttle.
    pub(crate) fn remember_persisted(&mut self, persisted: &Registry) {
        self.persisted_last_seen.clear();
        for device in &persisted.devices {
            let value = device.last_seen_ms();
            if value.is_finite() {
                self.persisted_last_seen.insert(device.device_id.clone(), value);
            }
        }
    }
}

/// The paired devices and the pairing window of one running bridge.
pub struct BridgeDevices {
    pub(crate) registry_path: PathBuf,
    pub(crate) clock: Clock,
    pub(crate) entropy: Arc<dyn Entropy>,
    pub(crate) log: Logger,
    saver: RegistrySaver,
    /// The file is there and is not a registry: kept aside before a save.
    damaged: AtomicBool,
    pub(crate) relay_epochs: Option<Arc<dyn RelayEpochs>>,
    audit: Option<Arc<dyn DeviceAudit>>,
    connections: Option<Arc<dyn DeviceConnections>>,
    pub(crate) state: Mutex<LiveState>,
    /// Held for the whole of every registry write, so writes never interleave.
    pub(crate) mutation: Mutex<()>,
    observers: Mutex<Vec<(u64, Arc<dyn RegistryObserver>)>>,
    next_observer: AtomicU64,
    background: Mutex<usize>,
    background_done: Condvar,
}

impl BridgeDevices {
    pub fn new(config: BridgeDevicesConfig) -> Arc<Self> {
        Arc::new(Self {
            registry_path: config.registry_path,
            clock: config.clock,
            entropy: config.entropy,
            log: config.log,
            saver: config.saver.unwrap_or_else(|| Arc::new(save_device_registry)),
            damaged: AtomicBool::new(false),
            relay_epochs: config.relay_epochs,
            audit: config.audit,
            connections: config.connections,
            state: Mutex::new(LiveState {
                registry: Registry::default(),
                persisted_last_seen: HashMap::new(),
                platform_stamps_tried: HashSet::new(),
                pending: None,
                pairing_failures: 0,
            }),
            mutation: Mutex::new(()),
            observers: Mutex::new(Vec::new()),
            next_observer: AtomicU64::new(1),
            background: Mutex::new(0),
            background_done: Condvar::new(),
        })
    }

    pub(crate) fn now(&self) -> i64 {
        (self.clock)()
    }

    pub(crate) fn save(&self, registry: &Registry) -> Result<(), RegistryWriteError> {
        if self.damaged.load(Ordering::SeqCst) {
            keep_damaged_registry(&self.registry_path, self.now()).map_err(RegistryWriteError)?;
            self.damaged.store(false, Ordering::SeqCst);
        }
        (self.saver)(&self.registry_path, registry).map_err(RegistryWriteError)
    }

    pub(crate) fn audit_append(&self, device_id: &str, route_id: &'static str, outcome: &'static str) {
        self.audit_append_as(device_id, route_id, outcome, None);
    }

    fn audit_append_as(&self, device_id: &str, route_id: &'static str, outcome: &'static str, decision: Option<&'static str>) {
        let Some(audit) = &self.audit else { return };
        let entry = AuditFields { device_id: device_id.to_owned(), route_id, outcome, decision };
        if let Err(message) = audit.append(&entry) {
            (self.log)("audit_append_failed", json!({ "message": message, "outcome": outcome }));
        }
    }

    // ── load ────────────────────────────────────────────────────────────────

    /// Load persisted devices before the socket opens. Returns the count; a
    /// file that is there but cannot be read is an error, never "no devices".
    pub fn hydrate(&self) -> std::io::Result<usize> {
        let _writing = lock(&self.mutation);
        let file = read_device_registry(&self.registry_path)?;
        self.damaged.store(matches!(file, RegistryFile::Damaged), Ordering::SeqCst);
        let loaded = match file {
            RegistryFile::Read(registry) => registry,
            RegistryFile::Absent | RegistryFile::Damaged => Registry::default(),
        };
        let mut state = lock(&self.state);
        state.remember_persisted(&loaded);
        state.registry = loaded;
        Ok(state.registry.devices.len())
    }

    // ── reads ───────────────────────────────────────────────────────────────

    /// Run `read` against the committed registry without copying it.
    pub fn with_registry<R>(&self, read: impl FnOnce(&Registry) -> R) -> R {
        read(&lock(&self.state).registry)
    }

    pub fn registry_snapshot(&self) -> Registry {
        lock(&self.state).registry.clone()
    }

    pub fn device_count(&self) -> usize {
        lock(&self.state).registry.devices.len()
    }

    /// Paired PCs, approved or still waiting for the owner's answer.
    pub fn pc_count(&self) -> usize {
        lock(&self.state).registry.devices.iter().filter(|device| device.device_kind == super::record::DeviceKind::Pc).count()
    }

    /// Is this device still paired? A paired device may use every route,
    /// once approved ([`Self::awaiting_approval`]).
    pub fn is_paired(&self, device_id: &str) -> bool {
        lock(&self.state).registry.contains(device_id)
    }

    /// Is this paired device still waiting for the owner's approval?
    pub fn awaiting_approval(&self, device_id: &str) -> bool {
        lock(&self.state).registry.find(device_id).is_some_and(|device| device.awaiting_approval())
    }

    /// Public device records for the desktop UI. NEVER includes secrets.
    pub fn list_devices(&self) -> Vec<PublicDevice> {
        lock(&self.state).registry.devices.iter().map(|device| device.public()).collect()
    }

    // ── the pairing window ──────────────────────────────────────────────────

    /// Open a pairing window, invalidating any previous one. Returns the code.
    pub fn open_pairing(&self) -> String {
        let pending = mint_pairing_code(self.now(), self.entropy.as_ref());
        let code = pending.code.clone();
        let mut state = lock(&self.state);
        state.pending = Some(pending);
        state.pairing_failures = 0;
        code
    }

    pub fn close_pairing(&self) {
        let mut state = lock(&self.state);
        state.pending = None;
        state.pairing_failures = 0;
    }

    /// The OPEN window's secrets (for the QR), or `None`.
    pub fn pending_pairing(&self) -> Option<PendingPairingSecrets> {
        lock(&self.state).pending.as_ref().map(|pending| PendingPairingSecrets {
            code: pending.code.clone(),
            nonce: pending.nonce.clone(),
            expires_at: pending.expires_at,
        })
    }

    /// `/health`'s `pairingOpen`.
    pub fn pairing_open(&self) -> bool {
        let now = self.now();
        lock(&self.state).pending.as_ref().is_some_and(|pending| pending.is_open(now))
    }

    /// The `/pair` gate a listener may check before reading the body.
    pub fn pairing_rate_limited(&self) -> bool {
        lock(&self.state).pairing_failures >= MAX_PAIRING_FAILURES_PER_CODE
    }

    // ── relay ───────────────────────────────────────────────────────────────

    /// Register a relay observer (`subscribeRelayRegistry`). Returns its id.
    pub fn subscribe(&self, observer: Arc<dyn RegistryObserver>) -> u64 {
        let id = self.next_observer.fetch_add(1, Ordering::Relaxed);
        lock(&self.observers).push((id, observer));
        id
    }

    pub fn unsubscribe(&self, id: u64) {
        lock(&self.observers).retain(|(candidate, _)| *candidate != id);
    }

    /// Tell every observer; `true` when every one of them acted on it.
    pub fn notify(&self, event: &RegistryEvent) -> bool {
        let observers: Vec<_> = lock(&self.observers).iter().map(|(_, observer)| Arc::clone(observer)).collect();
        let mut all_ok = true;
        let mut failed = false;
        for observer in observers {
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| observer.registry_changed(event))) {
                Ok(ok) => all_ok &= ok,
                Err(_) => {
                    failed = true;
                    all_ok = false;
                }
            }
        }
        if failed {
            (self.log)("companion_relay_observer_failed", json!({}));
        }
        all_ok
    }

    /// The relay keys for `room_id`: every paired device plus the open
    /// pairing window (`getRelayDescriptors`). Read-only; safe from hooks.
    pub fn relay_descriptors(&self, room_id: &str) -> Result<Vec<RelayDescriptor>, String> {
        let relay = self.relay_epochs.as_ref().ok_or_else(|| "companion_relay_unconfigured".to_owned())?;
        let state = lock(&self.state);
        let keys: Vec<RelayDeviceKey<'_>> = state
            .registry
            .devices
            .iter()
            .map(|device| RelayDeviceKey { device_id: &device.device_id, secret: &device.secret })
            .collect();
        let pending = state.pending.as_ref().map(|pending| RelayPendingKey { nonce: &pending.nonce, expires_at: pending.expires_at });
        relay.descriptors(room_id, &keys, pending)
    }

    // ── writes ──────────────────────────────────────────────────────────────

    fn after_revocation(&self, device_id: &str) {
        if let Some(relay) = &self.relay_epochs {
            if relay.revoke(device_id).is_err() {
                (self.log)("companion_relay_epoch_unavailable", json!({}));
            }
        }
        self.notify(&RegistryEvent::Revoked { device_id: device_id.to_owned() });
    }

    /// Revoke a device. Immediate: the next signed request fails. Durable
    /// first: a failed write leaves the device paired in memory AND on disk.
    pub fn revoke_device(&self, device_id: &str) -> Result<RevokeOutcome, RegistryWriteError> {
        self.revoke(device_id, None)
    }

    /// A device removing itself (`POST /companion/devices/self/revoke`):
    /// exactly the owner's revoke, its audit entry marked `bySelf`.
    pub fn revoke_device_by_self(&self, device_id: &str) -> Result<RevokeOutcome, RegistryWriteError> {
        let outcome = self.revoke_device_by_self_durably(device_id)?;
        if matches!(outcome, RevokeOutcome::Revoked { .. }) {
            self.finish_self_revoke(device_id);
        }
        Ok(outcome)
    }

    /// The self-revoke's first half: durable (disk, then memory), audited,
    /// so the device's next signed request already fails and the answer can
    /// say "revoked". Its relay key and open connections stay until
    /// [`Self::finish_self_revoke`], so the answer itself can still leave on
    /// them.
    pub fn revoke_device_by_self_durably(&self, device_id: &str) -> Result<RevokeOutcome, RegistryWriteError> {
        self.revoke_then(device_id, Some(DEVICE_SELF_REVOKE_DECISION), false)
    }

    /// The self-revoke's second half, once its answer has left: the relay
    /// key dropped, the registry's listeners told, open connections ended.
    pub fn finish_self_revoke(&self, device_id: &str) {
        self.after_revocation(device_id);
        if let Some(connections) = &self.connections {
            connections.end_device_connections(device_id);
        }
    }

    fn revoke(&self, device_id: &str, decision: Option<&'static str>) -> Result<RevokeOutcome, RegistryWriteError> {
        self.revoke_then(device_id, decision, true)
    }

    fn revoke_then(&self, device_id: &str, decision: Option<&'static str>, tear_down: bool) -> Result<RevokeOutcome, RegistryWriteError> {
        let _writing = lock(&self.mutation);
        let next = {
            let state = lock(&self.state);
            if !state.registry.contains(device_id) {
                return Ok(RevokeOutcome::NotFound);
            }
            revoke_device(&state.registry, device_id)
        };
        self.save(&next)?;
        let device_count = {
            let mut state = lock(&self.state);
            // Applied to what memory holds NOW: a "last seen" stamp made while
            // the file was being written is kept.
            state.registry = revoke_device(&state.registry, device_id);
            state.remember_persisted(&next);
            state.registry.devices.len()
        };
        if tear_down {
            self.after_revocation(device_id);
        }
        (self.log)("device_revoked", json!({ "deviceId": device_id, "remaining": device_count }));
        self.audit_append_as(device_id, "device-management", "device_revoked", decision);
        if tear_down {
            if let Some(connections) = &self.connections {
                connections.end_device_connections(device_id);
            }
        }
        Ok(RevokeOutcome::Revoked { device_count })
    }

    /// "Revoke all others": every paired device, in ONE durable write.
    pub fn revoke_all_devices(&self) -> Result<RevokeAllOutcome, RegistryWriteError> {
        let _writing = lock(&self.mutation);
        let revoked_device_ids: Vec<String> =
            lock(&self.state).registry.devices.iter().map(|device| device.device_id.clone()).collect();
        if revoked_device_ids.is_empty() {
            return Ok(RevokeAllOutcome { device_count: 0, revoked_device_ids });
        }
        let next = Registry::default();
        self.save(&next)?;
        {
            let mut state = lock(&self.state);
            state.registry = next.clone();
            state.remember_persisted(&next);
        }
        for device_id in &revoked_device_ids {
            self.after_revocation(device_id);
            self.audit_append(device_id, "device-management", "device_revoked");
        }
        if let Some(connections) = &self.connections {
            for device_id in &revoked_device_ids {
                connections.end_device_connections(device_id);
            }
        }
        (self.log)("devices_revoked", json!({ "count": revoked_device_ids.len() }));
        Ok(RevokeAllOutcome { device_count: 0, revoked_device_ids })
    }

    /// The owner allowed a waiting PC on this PC ("Allow"). Durable before
    /// memory shows it; until then every signed route still refuses it.
    /// Refusing is [`Self::revoke_device`]: the record is removed.
    pub fn approve_device(&self, device_id: &str) -> Result<ApproveOutcome, RegistryWriteError> {
        let _writing = lock(&self.mutation);
        let next = {
            let state = lock(&self.state);
            if state.registry.find(device_id).is_some_and(|device| !device.awaiting_approval()) {
                return Ok(ApproveOutcome::Approved);
            }
            let Some(next) = approve_device(&state.registry, device_id) else {
                return Ok(ApproveOutcome::NotFound);
            };
            next
        };
        self.save(&next)?;
        {
            let mut state = lock(&self.state);
            if let Some(approved) = approve_device(&state.registry, device_id) {
                state.registry = approved;
            }
            state.remember_persisted(&next);
        }
        (self.log)("device_approved", json!({ "deviceId": device_id }));
        self.audit_append(device_id, "device-management", "device_approved");
        Ok(ApproveOutcome::Approved)
    }

    /// Rename a paired device: the owner's words, validated, durable before
    /// memory shows them. Not audited (a label is not access).
    pub fn rename_device(&self, device_id: &str, raw_name: &Value) -> Result<RenameOutcome, RegistryWriteError> {
        let Ok(name) = normalize_device_rename(raw_name) else {
            return Ok(RenameOutcome::NameInvalid);
        };
        let _writing = lock(&self.mutation);
        let Some(next) = rename_device(&lock(&self.state).registry, device_id, &name) else {
            return Ok(RenameOutcome::NotFound);
        };
        self.save(&next)?;
        let mut state = lock(&self.state);
        if let Some(renamed) = rename_device(&state.registry, device_id, &name) {
            state.registry = renamed;
        }
        state.remember_persisted(&next);
        Ok(RenameOutcome::Renamed { name })
    }

    fn spawn_background(self: &Arc<Self>, work: impl FnOnce(&Self) + Send + 'static) {
        *lock(&self.background) += 1;
        let this = Arc::clone(self);
        std::thread::spawn(move || {
            work(&this);
            let mut running = lock(&this.background);
            *running -= 1;
            this.background_done.notify_all();
        });
    }

    /// Wait until no opportunistic save is in flight (tests, shutdown).
    pub fn wait_for_background_saves(&self) {
        let mut running = lock(&self.background);
        while *running > 0 {
            running = self.background_done.wait(running).unwrap_or_else(PoisonError::into_inner);
        }
    }

    /// Stamp a device as seen; persist only once the stamp has drifted more
    /// than a minute past what the file holds. Fire-and-forget: a failed save
    /// is logged bookkeeping, never an outcome the phone sees.
    pub fn touch_device(self: &Arc<Self>, device_id: &str) {
        let now = self.now();
        {
            let mut state = lock(&self.state);
            state.registry = touch_device(&state.registry, device_id, now);
            let Some(stamped) = state.registry.find(device_id).map(|device| device.last_seen_ms()) else {
                return;
            };
            if let Some(persisted) = state.persisted_last_seen.get(device_id) {
                if stamped - persisted <= LAST_SEEN_PERSIST_INTERVAL_MS as f64 {
                    return;
                }
            }
            // Claim the interval BEFORE saving: a burst schedules one save, and
            // a failed save waits out the next interval instead of retrying.
            state.persisted_last_seen.insert(device_id.to_owned(), stamped);
        }
        let device_id = device_id.to_owned();
        self.spawn_background(move |this| {
            let _writing = lock(&this.mutation);
            let snapshot = lock(&this.state).registry.clone();
            match this.save(&snapshot) {
                Ok(()) => lock(&this.state).remember_persisted(&snapshot),
                Err(error) => (this.log)(
                    "device_last_seen_persist_failed",
                    json!({ "deviceId": device_id, "message": error.0.to_string() }),
                ),
            }
        });
    }

    /// Record a device's platform (owner, 12 Oct 2026). `override_known`: the
    /// phone's own word (push registration); a User-Agent only fills an
    /// unknown platform, tried once per process. Durable before memory.
    pub fn remember_device_platform(self: &Arc<Self>, device_id: &str, platform: Option<DevicePlatform>, override_known: bool) {
        let Some(platform) = platform else { return };
        {
            let mut state = lock(&self.state);
            if stamp_device_platform(&state.registry, device_id, Some(platform), override_known).is_none() {
                return;
            }
            let attempt = (device_id.to_owned(), platform);
            if !override_known && state.platform_stamps_tried.contains(&attempt) {
                return;
            }
            state.platform_stamps_tried.insert(attempt);
        }
        let device_id = device_id.to_owned();
        self.spawn_background(move |this| {
            let _writing = lock(&this.mutation);
            let Some(next) = stamp_device_platform(&lock(&this.state).registry, &device_id, Some(platform), override_known) else {
                return;
            };
            match this.save(&next) {
                Ok(()) => {
                    let mut state = lock(&this.state);
                    if let Some(stamped) = stamp_device_platform(&state.registry, &device_id, Some(platform), override_known) {
                        state.registry = stamped;
                    }
                    state.remember_persisted(&next);
                }
                Err(error) => (this.log)(
                    "device_platform_persist_failed",
                    json!({ "deviceId": device_id, "message": error.0.to_string() }),
                ),
            }
        });
    }
}
