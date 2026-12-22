//! The outbound companion relay, wired (host.mjs's relay part): part d's
//! [`CompanionRelayBinding`] over this bridge's registry and handler, behind
//! the listener's [`RelayLink`].
//!
//! - [`EpochsAdapter`]: part d's durable epoch store as the registry's
//!   [`registry::RelayEpochs`] (pair, revoke and the relay pairing answer).
//! - [`DevicesRelayRegistry`]: `bridge.state.getRelayDescriptors(roomId)`.
//! - [`HandlerOverRelay`]: a relayed request served by the SAME handler the
//!   HTTPS listener runs (same signatures, same policy, same audit).
//! - [`BindingObserver`]: `subscribeRelayRegistry` (pair/revoke reach the relay).
//! - [`BridgeRelayLink`]: start/stop/connected and the QR's `relay` block.
use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use serde_json::{json, Value};

use crate::listener::{BoxFuture, BridgeHandler, RelayLink};
use crate::pairing::{RelayPublic, RelayQrDescriptor};
use crate::registry::{self, BridgeDevices, RegistryObserver, RelayDeviceKey, RelayKeyKind, RelayPendingKey};
use crate::relay::adapter::{BridgeRequestHandler, CompanionRelayAdapter, RelayHttpRequest, RelayHttpResponse, COMPANION_RELAY_RESPONSE_MAX_BYTES};
use crate::relay::binding::{
    relay_counters_path, relay_epochs_path, BindingParts, CompanionRelayBinding, DefaultTransportFactory, RegistryEvent, RelayRegistry, TransportFactory,
    SqliteReplayStoreFactory,
};
use crate::relay::crypto::{KeyKind, RelayDescriptor};
use crate::relay::owner::OwnerRelayConfig;
use crate::relay::runtime::{DispatcherFactory, RuntimeOptions};
use crate::relay::stores::{EpochDevice, EpochPending, RelayEpochs};
use crate::relay::{AbortSignal, RelayDispatcher};

/// Node bounded each relay registry listener call to 2.5 s.
const OBSERVER_BUDGET: Duration = Duration::from_millis(2_500);

/// Part d's epoch store, as the registry asks it.
pub struct EpochsAdapter(pub Arc<RelayEpochs>);

impl EpochsAdapter {
    /// `new CompanionRelayEpochs(<registry dir>/companion-relay-epochs.sqlite)`.
    pub fn beside(registry_path: &Path) -> Result<Self, String> {
        RelayEpochs::open(&relay_epochs_path(registry_path)).map(|epochs| Self(Arc::new(epochs)))
    }
}

fn to_registry(row: RelayDescriptor) -> registry::RelayDescriptor {
    registry::RelayDescriptor {
        room_id: row.room_id,
        device_id: row.device_id,
        epoch: row.epoch,
        key_kind: match row.key_kind {
            KeyKind::Pair => RelayKeyKind::Pair,
            KeyKind::Device => RelayKeyKind::Device,
        },
        secret: row.secret,
        expires_at_ms: row.expires_at_ms.and_then(|at| i64::try_from(at).ok()),
    }
}

fn to_relay(row: registry::RelayDescriptor) -> RelayDescriptor {
    RelayDescriptor {
        room_id: row.room_id,
        device_id: row.device_id,
        epoch: row.epoch,
        key_kind: match row.key_kind {
            RelayKeyKind::Pair => KeyKind::Pair,
            RelayKeyKind::Device => KeyKind::Device,
        },
        secret: row.secret,
        expires_at_ms: row.expires_at_ms.and_then(|at| u64::try_from(at).ok()),
    }
}

impl registry::RelayEpochs for EpochsAdapter {
    fn descriptors(
        &self,
        room_id: &str,
        devices: &[RelayDeviceKey<'_>],
        pending: Option<RelayPendingKey<'_>>,
    ) -> Result<Vec<registry::RelayDescriptor>, String> {
        let devices: Vec<EpochDevice> =
            devices.iter().map(|key| EpochDevice { device_id: key.device_id.to_owned(), secret: key.secret.to_owned() }).collect();
        let pending = pending.and_then(|key| Some(EpochPending { nonce: key.nonce.to_owned(), expires_at: u64::try_from(key.expires_at).ok()? }));
        Ok(self.0.descriptors(room_id, &devices, pending.as_ref())?.into_iter().map(to_registry).collect())
    }
    fn revoke(&self, device_id: &str) -> Result<(), String> {
        self.0.revoke(device_id)
    }
}

/// `getRelayDescriptors(roomId)` on the live registry.
pub struct DevicesRelayRegistry(pub Arc<BridgeDevices>);

impl RelayRegistry for DevicesRelayRegistry {
    fn relay_descriptors(&self, room_id: &str) -> crate::relay::BoxFuture<Result<Vec<RelayDescriptor>, String>> {
        let (devices, room_id) = (Arc::clone(&self.0), room_id.to_owned());
        Box::pin(async move {
            tokio::task::spawn_blocking(move || devices.relay_descriptors(&room_id))
                .await
                .map_err(|_| "companion_relay_registry_unavailable".to_owned())?
                .map(|rows| rows.into_iter().map(to_relay).collect())
        })
    }
}

fn relay_request(request: RelayHttpRequest) -> Result<crate::listener::BridgeRequest, String> {
    let mut builder = hyper::Request::builder().method(request.method.as_str()).uri(request.path.as_str());
    for (name, value) in &request.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    let body = Full::new(Bytes::from(request.body)).map_err(|never| match never {}).boxed();
    builder.body(body).map_err(|_| "companion_relay_request_invalid".to_owned())
}

/// A relayed request, served by the listener's own handler.
pub struct HandlerOverRelay(pub Arc<dyn BridgeHandler>);

impl BridgeRequestHandler for HandlerOverRelay {
    fn handle(&self, request: RelayHttpRequest, signal: AbortSignal) -> crate::relay::BoxFuture<Result<RelayHttpResponse, String>> {
        let handler = Arc::clone(&self.0);
        let built = relay_request(request);
        Box::pin(async move {
            let request = built?;
            let served = async {
                let response = handler.handle(request).await;
                let after_sent = response.extensions().get::<crate::listener::after_sent::AfterSent>().cloned();
                if let Some(after) = &after_sent {
                    after.disarm_body();
                }
                let status = response.status().as_u16();
                let headers: Vec<(String, String)> = response
                    .headers()
                    .iter()
                    .filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned())))
                    .collect();
                let content_type = headers.iter().find(|(name, _)| name == "content-type").map(|(_, value)| value.clone());
                let body = crate::listener::read_body_limited(response.into_body(), COMPANION_RELAY_RESPONSE_MAX_BYTES + 1)
                    .await
                    .map_err(|_| "companion_relay_response_invalid".to_owned())?
                    .to_vec();
                Ok(RelayHttpResponse { status, content_type, headers, body, after_sent })
            };
            tokio::select! {
                answer = served => answer,
                () = signal.aborted() => Err("companion_relay_request_aborted".to_owned()),
            }
        })
    }
}

fn binding_event(event: &registry::RegistryEvent) -> RegistryEvent {
    match event {
        registry::RegistryEvent::Paired { .. } => RegistryEvent::Paired,
        registry::RegistryEvent::Revoked { device_id } => RegistryEvent::Revoked(device_id.clone()),
        registry::RegistryEvent::PairingChanged => RegistryEvent::PairingChanged,
    }
}

/// `subscribeRelayRegistry`: committed registry events reach the relay,
/// each bounded like Node's listener call. The registry calls it from a
/// blocking thread (pair, revoke), never from a runtime worker.
pub struct BindingObserver {
    binding: Weak<CompanionRelayBinding>,
    runtime: tokio::runtime::Handle,
}

impl RegistryObserver for BindingObserver {
    fn registry_changed(&self, event: &registry::RegistryEvent) -> bool {
        let Some(binding) = self.binding.upgrade() else { return false };
        let event = binding_event(event);
        let (sender, receiver) = std::sync::mpsc::channel();
        self.runtime.spawn(async move {
            let _ = sender.send(binding.on_registry_event(event).await);
        });
        match receiver.recv_timeout(OBSERVER_BUDGET) {
            // A revoke is applied at once (None); a membership refresh must succeed.
            Ok(None) | Ok(Some(Ok(()))) => true,
            _ => false,
        }
    }
}

/// The relay of one transport start.
pub struct BridgeRelayLink {
    binding: Arc<CompanionRelayBinding>,
    devices: Arc<BridgeDevices>,
    public: RelayPublic,
    subscription: u64,
}

impl BridgeRelayLink {
    /// host.mjs: `new CompanionRelayBinding({bridge, config, replayStorePath, ...})`.
    /// Needs a current tokio runtime (the observer's).
    pub fn new(config: OwnerRelayConfig, registry_path: &Path, devices: Arc<BridgeDevices>, handler: Arc<dyn BridgeHandler>) -> Self {
        Self::new_with_dial(config, registry_path, devices, handler, None)
    }

    /// The same, dialing `dial_override` (a loopback `ws://` fake) when set.
    pub fn new_with_dial(
        config: OwnerRelayConfig,
        registry_path: &Path,
        devices: Arc<BridgeDevices>,
        handler: Arc<dyn BridgeHandler>,
        dial_override: Option<String>,
    ) -> Self {
        let public = RelayPublic { url: config.url.clone(), room_id: config.room_id.clone() };
        let relayed: Arc<dyn BridgeRequestHandler> = Arc::new(HandlerOverRelay(handler));
        let dispatchers: DispatcherFactory =
            Arc::new(move || Arc::new(CompanionRelayAdapter::new(Arc::clone(&relayed))) as Arc<dyn RelayDispatcher>);
        let binding = CompanionRelayBinding::new(BindingParts {
            config: Some(config),
            replay_store_path: relay_counters_path(registry_path),
            registry: Arc::new(DevicesRelayRegistry(Arc::clone(&devices))),
            dispatchers,
            transports: match dial_override {
                None => Arc::new(DefaultTransportFactory) as Arc<dyn TransportFactory>,
                Some(dial) => Arc::new(LoopbackDialTransportFactory(dial)),
            },
            stores: Arc::new(SqliteReplayStoreFactory),
            runtime_options: RuntimeOptions::default(),
        });
        let subscription = devices.subscribe(Arc::new(BindingObserver {
            binding: Arc::downgrade(&binding),
            runtime: tokio::runtime::Handle::current(),
        }));
        Self { binding, devices, public, subscription }
    }

    pub fn binding(&self) -> &Arc<CompanionRelayBinding> {
        &self.binding
    }
}

impl RelayLink for BridgeRelayLink {
    fn start(&self) -> BoxFuture<Result<(), ()>> {
        let binding = Arc::clone(&self.binding);
        Box::pin(async move { binding.start().await.map(|_| ()).map_err(|_| ()) })
    }
    fn is_connected(&self) -> bool {
        self.binding.is_connected()
    }
    fn stop(&self) {
        self.devices.unsubscribe(self.subscription);
        self.binding.stop();
    }
    /// host.mjs openPairing: refresh relay membership for the new window, then
    /// this nonce's pair descriptor, only while connected.
    fn pairing_descriptor(&self, nonce: &str) -> BoxFuture<Option<Value>> {
        let (binding, devices, public, nonce) = (Arc::clone(&self.binding), Arc::clone(&self.devices), self.public.clone(), nonce.to_owned());
        Box::pin(async move {
            if !binding.is_connected() || binding.on_registry_event(RegistryEvent::PairingChanged).await != Some(Ok(())) {
                return None;
            }
            let room_id = public.room_id.clone();
            let rows = tokio::task::spawn_blocking(move || devices.relay_descriptors(&room_id)).await.ok()?.ok()?;
            let row = rows.into_iter().find(|row| row.key_kind == RelayKeyKind::Pair && row.secret == nonce)?;
            let descriptor = RelayQrDescriptor { v: 1, url: public.url, room_id: public.room_id, pair_device_id: row.device_id, epoch: row.epoch };
            // A route the phone would refuse is left out; the LAN envelope stays.
            descriptor.is_valid().then(|| {
                json!({
                    "v": descriptor.v,
                    "url": descriptor.url,
                    "roomId": descriptor.room_id,
                    "pairDeviceId": descriptor.pair_device_id,
                    "epoch": descriptor.epoch,
                })
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descriptors_cross_between_the_registry_and_the_relay_unchanged() {
        let row = RelayDescriptor {
            room_id: "room_1".into(),
            device_id: "pair_1".into(),
            epoch: 3,
            key_kind: KeyKind::Pair,
            secret: "a".repeat(64),
            expires_at_ms: Some(1_700_000_000_000),
        };
        let back = to_relay(to_registry(row.clone()));
        assert_eq!(
            (back.room_id, back.device_id, back.epoch, back.key_kind == KeyKind::Pair, back.secret, back.expires_at_ms),
            (row.room_id, row.device_id, row.epoch, true, row.secret, row.expires_at_ms)
        );
    }

    #[tokio::test]
    async fn a_relayed_request_is_served_by_the_bridge_handler_and_an_abort_settles_it() {
        let handler: Arc<dyn BridgeHandler> = Arc::new(|request: crate::listener::BridgeRequest| async move {
            let path = request.uri().path().to_owned();
            if path == "/hang" {
                std::future::pending::<()>().await;
            }
            let mut response = crate::listener::json_response(hyper::StatusCode::OK, &json!({ "ok": true, "path": path }));
            response.headers_mut().insert("x-codevalanche-fingerprint", "f1".parse().unwrap());
            response
        });
        let relayed = HandlerOverRelay(handler);
        let request = |path: &str| RelayHttpRequest { method: "GET".into(), path: path.into(), headers: vec![], body: vec![] };
        let answer = relayed.handle(request("/mirror/runs"), AbortSignal::new()).await.unwrap();
        assert_eq!(answer.status, 200);
        assert_eq!(serde_json::from_slice::<Value>(&answer.body).unwrap()["path"], "/mirror/runs");
        assert!(answer.headers.iter().any(|(name, value)| name == "x-codevalanche-fingerprint" && value == "f1"));
        assert!(answer.content_type.unwrap().starts_with("application/json"));
        let signal = AbortSignal::new();
        let pending = relayed.handle(request("/hang"), signal.clone());
        signal.abort();
        assert!(pending.await.is_err());
    }

    #[test]
    fn the_epoch_store_beside_the_registry_answers_the_registry() {
        let dir = tempfile::tempdir().unwrap();
        let registry_path = dir.path().join("devices.json");
        let epochs = EpochsAdapter::beside(&registry_path).unwrap();
        let secret = "b".repeat(64);
        let rows = registry::RelayEpochs::descriptors(
            &epochs,
            "room_1",
            &[RelayDeviceKey { device_id: "dev_0123456789abcdef", secret: &secret }],
            None,
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0].device_id.as_str(), rows[0].key_kind, rows[0].epoch >= 1), ("dev_0123456789abcdef", RelayKeyKind::Device, true));
        registry::RelayEpochs::revoke(&epochs, "dev_0123456789abcdef").unwrap();
        assert!(dir.path().join("companion-relay-epochs.sqlite").is_file());
    }
}

/// Local fakes only: the real encrypted transport, dialing a loopback relay.
struct LoopbackDialTransportFactory(String);

impl TransportFactory for LoopbackDialTransportFactory {
    fn create(
        &self,
        config: &OwnerRelayConfig,
        store: Arc<dyn crate::relay::stores::ReplayStore>,
        devices: Arc<dyn crate::relay::RelayDeviceSource>,
    ) -> Result<Arc<dyn crate::relay::RelayConnector>, String> {
        let options = crate::relay::transport::TransportOptions {
            url: config.url.clone(),
            room_id: config.room_id.clone(),
            host_token: config.host_token.clone(),
            replay_store: store,
            devices,
            dial_override: Some(self.0.clone()),
            timing: Default::default(),
        };
        Ok(Arc::new(crate::relay::transport::CompanionEncryptedTransport::new(true, options)?))
    }
}
