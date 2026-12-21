//! Browser sessions use the encrypted outbound companion transport. Pairing
//! and approved sessions have separate rooms, rosters and dispatchers.
use super::codec::{fail, BoxFuture, Fail, Result, Signal};
use super::service::{DeviceSource, LinkSpec, RelayAdapter, RelayChannel, RelayDevice, RelayLink};
use crate::relay::{
    crypto::{KeyKind, RelayDescriptor},
    peer::Peer,
    runtime::{CompanionOutboundRelayRuntime, RuntimeOptions},
    stores::SqliteReplayStore,
    transport::{CompanionEncryptedTransport, TransportOptions, TransportTiming},
    AbortSignal, RelayDeviceSource, RelayDispatcher,
};
use serde_json::Value;
use std::sync::{Arc, Mutex, Weak};

#[derive(Default)]
pub struct BrowserCompanionLink {
    counters: Mutex<Weak<SqliteReplayStore>>,
    #[cfg(test)]
    pub(super) dial: Option<String>,
}

struct Roster {
    source: Arc<dyn DeviceSource>,
    pairing: bool,
}

impl RelayDeviceSource for Roster {
    // Web rooms cannot issue phone /pair receipts.
    fn get_devices(&self) -> crate::relay::BoxFuture<Result<Vec<RelayDescriptor>, String>> {
        Box::pin(async { Err("relay_registry_invalid".into()) })
    }

    fn peers(&self) -> crate::relay::BoxFuture<Result<Vec<Peer>, String>> {
        let pairing = self.pairing;
        let entries = self.source.devices();
        Box::pin(async move {
            entries.into_iter().map(|entry| {
                match entry {
                    RelayDevice::Pairing(d) if pairing && d.key_kind == "device" => Peer::companion(&RelayDescriptor {
                        room_id: d.room_id,
                        device_id: d.device_id,
                        epoch: u64::from(d.epoch),
                        key_kind: KeyKind::Device,
                        secret: d.secret,
                        expires_at_ms: None,
                    }),
                    RelayDevice::Web(d) if !pairing => Peer::browser(d),
                    _ => return Err("relay_registry_invalid".into()),
                }.map_err(|error| error.code().to_owned())
            }).collect()
        })
    }
}

struct Forward(Arc<dyn RelayAdapter>);

impl RelayDispatcher for Forward {
    fn dispatch(&self, packet: Value, cancel: AbortSignal) -> crate::relay::BoxFuture<Result<Value, String>> {
        let adapter = self.0.clone();
        Box::pin(async move {
            let signal = Signal::new();
            tokio::select! {
                biased;
                _ = cancel.aborted() => {
                    signal.abort();
                    Err("web_remote_off".into())
                }
                result = adapter.dispatch(packet, Some(signal.clone())) => result.map_err(|e| e.0),
            }
        })
    }
}

struct Live(Arc<CompanionOutboundRelayRuntime>);

impl Drop for Live {
    fn drop(&mut self) {
        self.0.stop();
    }
}

impl RelayChannel for Live {
    fn status(&self) -> String {
        self.0.state().status.into()
    }

    fn connected(&self) -> bool {
        self.0.state().status == "connected"
    }

    fn device_revoked(&self, id: &str) {
        self.0.device_revoked(id);
    }

    fn refresh_devices(&self) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            self.0.refresh_connected_devices().await.map_err(|_| Fail::web("offline"))
        })
    }

    fn stop(&self) {
        self.0.stop();
    }
}

impl RelayLink for BrowserCompanionLink {
    fn start(&self, spec: LinkSpec, adapter: Arc<dyn RelayAdapter>, devices: Arc<dyn DeviceSource>) -> BoxFuture<'_, Result<Arc<dyn RelayChannel>>> {
        Box::pin(async move {
            let pairing = spec.replay_store.is_none();
            let counters = {
                let mut primary = self.counters.lock().map_err(|_| Fail::web("configuration_required"))?;
                if let Some(path) = spec.replay_store {
                    if primary.upgrade().is_some() {
                        return fail("already_enabled");
                    }
                    let store = Arc::new(SqliteReplayStore::open(&path).map_err(|_| Fail::web("configuration_required"))?);
                    *primary = Arc::downgrade(&store);
                    store
                } else {
                    primary.upgrade().ok_or_else(|| Fail::web("off"))?
                }
            };
            let options = TransportOptions {
                url: spec.url,
                room_id: spec.room_id.clone(),
                host_token: spec.host_token,
                replay_store: counters,
                devices: Arc::new(Roster { source: devices, pairing }),
                #[cfg(test)]
                dial_override: self.dial.as_ref().map(|origin| format!("{origin}/v1/companion-relay/{room_id}", room_id = spec.room_id)),
                #[cfg(not(test))]
                dial_override: None,
                timing: TransportTiming::default(),
            };
            let transport = CompanionEncryptedTransport::new(true, options).map_err(|_| Fail::web("configuration_required"))?;
            let runtime = CompanionOutboundRelayRuntime::new(
                Arc::new(transport),
                Arc::new(move || Arc::new(Forward(adapter.clone()))),
                RuntimeOptions::default(),
            ).map_err(|_| Fail::web("configuration_required"))?;
            let live = Arc::new(Live(runtime));
            live.0.start().await;
            if pairing && !live.connected() {
                return fail("offline");
            }
            Ok(live as Arc<dyn RelayChannel>)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::relay::crypto::{b64, token_hash};
    use crate::web_remote::{keys::WebCredentials, protocol::WebDescriptor};

    struct OneBrowser(WebDescriptor);

    impl DeviceSource for OneBrowser {
        fn devices(&self) -> Vec<RelayDevice> {
            vec![RelayDevice::Web(self.0.clone())]
        }
    }

    #[tokio::test]
    async fn approved_browser_is_not_a_pairing_ticket() {
        let route_token = b64(&[5; 32]);
        let mut browser = WebDescriptor {
            device_id: "viewer_a".into(),
            room_id: "desktop_a".into(),
            epoch: 1,
            credentials: WebCredentials {
                key: [6; 32],
                route_token_hash: token_hash(&route_token),
                route_token,
            },
        };
        let roster = |d: &WebDescriptor, pairing| Roster { source: Arc::new(OneBrowser(d.clone())), pairing };
        assert!(roster(&browser, false).peers().await.is_ok_and(|peers| peers.len() == 1));
        assert!(roster(&browser, true).peers().await.is_err());
        assert!(roster(&browser, false).get_devices().await.is_err());
        browser.epoch = 0;
        assert!(roster(&browser, false).peers().await.is_err());
        browser.epoch = 1;
        browser.credentials.route_token = b64(&[4; 32]);
        assert!(roster(&browser, false).peers().await.is_err());
    }
}
