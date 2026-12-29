//! `createBridge` (server.mjs) and host.mjs's assembly: the listener runtime's
//! [`BridgeComponents`] built from the real parts.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::audit_chain::{AuditChain, FileAuditChain, SharedAudit};
use super::connections::DeviceConnectionTracker;
use super::handler::{HandlerParts, PhoneBridgeHandler};
use super::push::{ExpoPushStore, PushStore};
use super::relay_link::{BridgeRelayLink, EpochsAdapter};
use crate::listener::{
    BoxFuture, BridgeComponents, BridgeHandler, ComposedBridge, LanEnvelopeInput, PairingRegistry, PendingPairing,
    PushTokens, RelayLink, StartContext,
};
use crate::pairing::{
    build_lan_pairing_envelope, computer_host_name, read_device_kinds, DeviceKindGate, DeviceKinds, LegacyBrowserGate, RelayPublic,
    RequestRefusalCounter,
};
use crate::policy::dispatch::{DeviceAuthority, DispatchConfig, Dispatcher, Engine, Log};
use crate::registry::host::host_rename_device;
use crate::registry::{ApproveOutcome, BridgeDevices, BridgeDevicesConfig, Logger, RelayEpochs, RevokeAllOutcome, RevokeOutcome};
use crate::relay::binding::prepare_owner_relay;
use crate::relay::owner::{read_companion_relay_owner_config, OwnerRelayConfig};

/// Builds the engine one start's routes forward to. The shell implements it
/// on its native routes in process; [`super::LoopbackHttpEngineFactory`] does
/// it over loopback HTTP for a bridge hosted outside the shell.
pub trait EngineFactory: Send + Sync + 'static {
    /// Err is a closed start code (`bridge_start_failed` unless named).
    fn engine(&self, context: &StartContext) -> Result<Arc<dyn Engine>, &'static str>;
}

/// What the composition is configured with, once per process.
pub struct PhoneBridgeOptions {
    pub engine: Arc<dyn EngineFactory>,
    /// The audit chain. `None` (the default): part d's `audit-log.jsonl`
    /// beside each registry, as server.mjs.
    pub audit: Option<Arc<dyn AuditChain>>,
    /// The push-token store. `None` (the default): part d's
    /// `push-tokens.json` beside each registry, sent through Expo.
    pub push: Option<Arc<dyn PushStore>>,
    /// The companion relay origin a first start provisions this desktop's
    /// room on (host.mjs: `COMPANION_RELAY_PUBLIC_ORIGIN`). `None` (the
    /// default) keeps the bridge LAN-only and writes no relay files.
    pub relay_origin: Option<String>,
    /// Local fakes only: the desktop transport dials this loopback `ws://`
    /// URL instead of the relay URL (the QR still names the real `wss:` one).
    #[doc(hidden)]
    pub relay_dial_override: Option<String>,
    /// `os.hostname()`: the name a phone learns when it pairs.
    pub host_name: String,
    /// Operator log (stderr in host.mjs). Never secrets.
    pub log: Logger,
    pub dispatch: DispatchConfig,
    /// Which kinds may pair and use the routes, read per request. Default:
    /// [`DeviceKinds::PHONES_ONLY`] (the shell passes its two switches).
    pub device_kinds: Arc<dyn DeviceKindGate>,
}

impl PhoneBridgeOptions {
    pub fn new(engine: Arc<dyn EngineFactory>) -> Self {
        Self {
            engine,
            audit: None,
            push: None,
            relay_origin: None,
            relay_dial_override: None,
            host_name: system_host_name(),
            log: Arc::new(|_, _| {}),
            dispatch: DispatchConfig::default(),
            device_kinds: Arc::new(DeviceKinds::PHONES_ONLY),
        }
    }
}

/// `os.hostname()` (part b's [`computer_host_name`]), `localhost` without one.
pub fn system_host_name() -> String {
    computer_host_name().filter(|name| !name.trim().is_empty()).unwrap_or_else(|| "localhost".to_owned())
}

/// The registry as the runtime reads it (`bridge.state`).
pub struct RegistryAdapter {
    pub devices: Arc<BridgeDevices>,
    /// The name the QR carries (`hostName`).
    pub host_name: Option<String>,
    /// The switches: may a PC pair now?
    pub device_kinds: Arc<dyn DeviceKindGate>,
}

impl PairingRegistry for RegistryAdapter {
    fn hydrate(&self) -> BoxFuture<Result<usize, &'static str>> {
        let devices = Arc::clone(&self.devices);
        Box::pin(async move {
            tokio::task::spawn_blocking(move || devices.hydrate())
                .await
                .ok()
                .and_then(Result::ok)
                .ok_or("registry_unreadable")
        })
    }
    fn device_count(&self) -> usize {
        self.devices.device_count()
    }
    fn paired_pc_count(&self) -> usize {
        self.devices.pc_count()
    }
    fn open_pairing(&self) -> Option<PendingPairing> {
        let code = self.devices.open_pairing();
        self.devices
            .pending_pairing()
            .filter(|pending| pending.code == code)
            .and_then(|pending| {
                Some(PendingPairing { code: pending.code, nonce: pending.nonce, expires_at: u64::try_from(pending.expires_at).ok()? })
            })
    }
    fn pending_nonce(&self) -> Option<String> {
        self.devices.pending_pairing().map(|pending| pending.nonce)
    }
    fn close_pairing(&self) {
        self.devices.close_pairing();
    }
    fn pairing_open(&self) -> bool {
        self.devices.pairing_open()
    }
    fn lan_pairing_envelope(&self, input: &LanEnvelopeInput) -> Option<String> {
        let expires_at = i64::try_from(input.expires_at).ok()?;
        build_lan_pairing_envelope(&input.code, &input.nonce, &input.endpoints, expires_at, &input.spki_sha256, self.host_name.as_deref(), None)
            .ok()
    }
    fn list_devices(&self) -> Vec<Value> {
        self.devices
            .list_devices()
            .into_iter()
            .filter_map(|device| serde_json::to_value(device).ok())
            .collect()
    }
    fn revoke_device(&self, device_id: &str) -> BoxFuture<Result<Value, ()>> {
        let devices = Arc::clone(&self.devices);
        let device_id = device_id.to_owned();
        Box::pin(async move {
            match tokio::task::spawn_blocking(move || devices.revoke_device(&device_id)).await {
                Ok(Ok(RevokeOutcome::Revoked { device_count })) => Ok(json!({ "ok": true, "deviceCount": device_count })),
                Ok(Ok(RevokeOutcome::NotFound)) => Ok(json!({ "ok": false, "error": "device_not_found" })),
                _ => Err(()),
            }
        })
    }
    fn rename_device(&self, device_id: &Value, name: &Value) -> BoxFuture<Value> {
        let devices = Arc::clone(&self.devices);
        let (device_id, name) = (device_id.clone(), name.clone());
        Box::pin(async move {
            tokio::task::spawn_blocking(move || host_rename_device(Some(&devices), &device_id, &name))
                .await
                .unwrap_or_else(|_| json!({ "ok": false, "error": "device_registry_rename_failed" }))
        })
    }
    fn revoke_all_devices(&self) -> BoxFuture<Result<RevokeAllOutcome, ()>> {
        let devices = Arc::clone(&self.devices);
        Box::pin(async move {
            match tokio::task::spawn_blocking(move || devices.revoke_all_devices()).await {
                Ok(Ok(outcome)) => Ok(outcome),
                _ => Err(()),
            }
        })
    }
    fn approve_device(&self, device_id: &str) -> BoxFuture<Value> {
        let devices = Arc::clone(&self.devices);
        let device_id = device_id.to_owned();
        Box::pin(async move {
            match tokio::task::spawn_blocking(move || devices.approve_device(&device_id)).await {
                Ok(Ok(ApproveOutcome::Approved)) => json!(crate::registry::host::DeviceApproved { ok: true }),
                Ok(Ok(ApproveOutcome::NotFound)) => json!({ "ok": false, "error": "device_not_found" }),
                _ => json!({ "ok": false, "error": "device_registry_approve_failed" }),
            }
        })
    }
    fn pcs_allowed(&self) -> bool {
        read_device_kinds(self.device_kinds.as_ref()).pcs
    }
}

/// Is this device still paired? (`authorized` in server.mjs).
pub struct DevicesAuthority(pub Arc<BridgeDevices>);

impl DeviceAuthority for DevicesAuthority {
    fn authorized(&self, device_id: &str) -> bool {
        self.0.is_paired(device_id)
    }
}

/// `authorizeLegacyBrowser: () => !isWebRemoteActive(webRemoteRoot)` (host.mjs).
pub struct WebRemoteInactive(pub PathBuf);

impl LegacyBrowserGate for WebRemoteInactive {
    fn authorize(&self, _device_id: Option<&str>) -> bool {
        !crate::web_remote::active::is_active(&self.0, &crate::web_remote::active::SystemProbe)
    }
}

/// Answers nothing: a registry-only composition has no listener.
fn no_routes() -> Arc<dyn BridgeHandler> {
    Arc::new(|_request: crate::listener::BridgeRequest| async {
        crate::listener::json_response(hyper::StatusCode::NOT_FOUND, &json!({ "ok": false, "error": "route_not_found" }))
    })
}

/// The relay a start prepared in `compose`, for `relay` to build.
struct PreparedRelay {
    config: OwnerRelayConfig,
    registry_path: PathBuf,
    devices: Arc<BridgeDevices>,
}

/// The real bridge, for the listener runtime.
pub struct PhoneBridgeComponents {
    options: PhoneBridgeOptions,
    /// One chain per registry file, shared by the start and offline paths.
    audits: Mutex<HashMap<PathBuf, SharedAudit>>,
    pushes: Mutex<HashMap<PathBuf, Arc<dyn PushStore>>>,
    /// The last `compose`'s relay, taken by `relay` for the same start.
    prepared: Mutex<Option<PreparedRelay>>,
}

impl PhoneBridgeComponents {
    pub fn new(options: PhoneBridgeOptions) -> Self {
        Self { options, audits: Mutex::default(), pushes: Mutex::default(), prepared: Mutex::default() }
    }

    fn audit(&self, registry_path: &Path) -> SharedAudit {
        if let Some(audit) = &self.options.audit {
            return SharedAudit(Arc::clone(audit));
        }
        let mut audits = self.audits.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        audits
            .entry(registry_path.to_path_buf())
            .or_insert_with(|| SharedAudit(Arc::new(FileAuditChain::beside(registry_path))))
            .clone()
    }

    fn push(&self, registry_path: &Path) -> Arc<dyn PushStore> {
        if let Some(push) = &self.options.push {
            return Arc::clone(push);
        }
        let mut pushes = self.pushes.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        Arc::clone(pushes.entry(registry_path.to_path_buf()).or_insert_with(|| Arc::new(ExpoPushStore::beside(registry_path))))
    }

    /// host.mjs start: provision the relay room on first start, then read the
    /// owner config and open the epoch store. Offline (`provision` false):
    /// only an existing config is read, so a revoke still bumps the epoch.
    fn relay_config(&self, registry_path: &Path, provision: bool) -> Option<(OwnerRelayConfig, Arc<dyn RelayEpochs>)> {
        let origin = self.options.relay_origin.as_deref()?;
        let config = if provision {
            prepare_owner_relay(registry_path, origin)?
        } else {
            read_companion_relay_owner_config(registry_path).ok().flatten()?
        };
        match EpochsAdapter::beside(registry_path) {
            Ok(epochs) => Some((config, Arc::new(epochs))),
            Err(_) => {
                (self.options.log)("companion_relay_owner_configuration_unavailable", json!({}));
                None
            }
        }
    }

    fn devices(
        &self,
        registry_path: &Path,
        connections: Option<Arc<DeviceConnectionTracker>>,
        relay_epochs: Option<Arc<dyn RelayEpochs>>,
    ) -> Arc<BridgeDevices> {
        let mut config = BridgeDevicesConfig::new(registry_path);
        config.log = Arc::clone(&self.options.log);
        config.audit = Some(Arc::new(self.audit(registry_path)));
        config.connections = connections.map(|tracker| tracker as Arc<dyn crate::registry::DeviceConnections>);
        config.relay_epochs = relay_epochs;
        BridgeDevices::new(config)
    }
}

impl BridgeComponents for PhoneBridgeComponents {
    fn compose(&self, context: &StartContext) -> Result<ComposedBridge, &'static str> {
        let engine = self.options.engine.engine(context)?;
        let tracker = Arc::new(DeviceConnectionTracker::new());
        let relay = self.relay_config(&context.registry_path, true);
        let relay_public = relay.as_ref().map(|(config, _)| RelayPublic { url: config.url.clone(), room_id: config.room_id.clone() });
        let devices = self.devices(&context.registry_path, Some(Arc::clone(&tracker)), relay.as_ref().map(|(_, epochs)| Arc::clone(epochs)));
        let audit = self.audit(&context.registry_path);
        let log: Log = Arc::clone(&self.options.log);
        let dispatcher = Dispatcher::new(
            engine,
            Arc::new(DevicesAuthority(Arc::clone(&devices))),
            Arc::new(audit.clone()),
            Arc::clone(&log),
            self.options.dispatch.clone(),
        );
        let clock = Arc::new(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_millis() as i64)
                .unwrap_or(0)
        });
        let refusals = RequestRefusalCounter::beside_registry(Some(&context.registry_path), clock, Arc::clone(&log));
        let handler = PhoneBridgeHandler::new(HandlerParts {
            devices: Arc::clone(&devices),
            dispatcher: Arc::new(dispatcher),
            connections: tracker,
            refusals: Arc::new(refusals),
            audit: audit.clone(),
            push: Some(self.push(&context.registry_path)),
            relay_public,
            legacy_browser: Arc::new(WebRemoteInactive(context.web_remote_root.clone())),
            host_name: self.options.host_name.clone(),
            device_kinds: Arc::clone(&self.options.device_kinds),
            log,
        });
        *self.prepared.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = relay.map(|(config, _)| PreparedRelay {
            config,
            registry_path: context.registry_path.clone(),
            devices: Arc::clone(&devices),
        });
        Ok(ComposedBridge {
            registry: Arc::new(RegistryAdapter {
                devices,
                host_name: Some(self.options.host_name.clone()),
                device_kinds: Arc::clone(&self.options.device_kinds),
            }),
            audit: Arc::new(audit),
            handler: Arc::new(handler),
        })
    }

    fn compose_offline(&self, registry_path: &Path) -> Result<ComposedBridge, &'static str> {
        let epochs = self.relay_config(registry_path, false).map(|(_, epochs)| epochs);
        let devices = self.devices(registry_path, None, epochs);
        Ok(ComposedBridge {
            registry: Arc::new(RegistryAdapter {
                devices,
                host_name: Some(self.options.host_name.clone()),
                device_kinds: Arc::clone(&self.options.device_kinds),
            }),
            audit: Arc::new(self.audit(registry_path)),
            handler: no_routes(),
        })
    }

    fn push_tokens(&self, registry_path: &Path) -> Option<Arc<dyn PushTokens>> {
        Some(self.push(registry_path) as Arc<dyn PushTokens>)
    }

    fn relay(&self, context: &StartContext, bridge: &ComposedBridge) -> BoxFuture<Option<Arc<dyn RelayLink>>> {
        let prepared = self
            .prepared
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .filter(|prepared| prepared.registry_path == context.registry_path);
        let handler = Arc::clone(&bridge.handler);
        let dial = self.options.relay_dial_override.clone();
        Box::pin(async move {
            let prepared = prepared?;
            let link = BridgeRelayLink::new_with_dial(prepared.config, &prepared.registry_path, prepared.devices, handler, dial);
            Some(Arc::new(link) as Arc<dyn RelayLink>)
        })
    }
}
