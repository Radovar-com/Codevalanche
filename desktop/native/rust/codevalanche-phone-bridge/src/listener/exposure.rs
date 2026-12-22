//! Moving an on-demand listener between this computer only and the home network,
//! and the relay that starts with it. [`super`] owns the lifecycle.

use std::sync::{Arc, Mutex};

use tokio::sync::watch;

use super::super::bind::{bind_address_for, bind_host_for, LAN_HOST};
use super::super::components::{BridgeComponents, ComposedBridge, StartContext};
use super::super::server::{bind, ListenerConfig, ListenerLimits};
use super::{lan_wanted, BridgeStatus, Inner, LanExposure};

/// The outbound relay, in the background; a failure leaves LAN as it is.
pub(super) fn spawn_relay_on(
    inner_slot: &Arc<Mutex<Inner>>,
    components: &dyn BridgeComponents,
    lifecycle: u64,
    context: StartContext,
    composed: ComposedBridge,
) {
    let (ready_tx, ready_rx) = watch::channel(false);
    let epoch = {
        let mut inner = inner_slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        inner.relay_ready = Some(ready_rx);
        inner.relay_epoch
    };
    let relay_future = components.relay(&context, &composed);
    // Weak: the background task must not keep a dropped runtime alive.
    let slot = Arc::downgrade(inner_slot);
    tokio::spawn(async move {
        let relay = relay_future.await;
        let installed = relay.as_ref().is_some_and(|relay| {
            let Some(inner) = slot.upgrade() else {
                return false;
            };
            let mut inner = inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            // Only the start that asked for it, and only while it is live.
            if inner.lifecycle != lifecycle || inner.status != BridgeStatus::Ready || inner.relay_epoch != epoch {
                return false;
            }
            inner.relay = Some(Arc::clone(relay));
            true
        });
        if let Some(relay) = relay {
            if !installed {
                relay.stop();
            } else if relay.start().await.is_err() {
                relay.stop();
                if let Some(inner) = slot.upgrade() {
                    let mut inner = inner
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if inner
                        .relay
                        .as_ref()
                        .is_some_and(|current| Arc::ptr_eq(current, &relay))
                    {
                        inner.relay = None;
                    }
                }
            }
        }
        let _ = ready_tx.send(true);
    });
}

/// What an on-demand listener needs to move between 127.0.0.1 and the LAN,
/// detached from the runtime so the periodic recheck holds no strong
/// reference to it.
pub(super) struct Exposer {
    pub(super) inner: std::sync::Weak<Mutex<Inner>>,
    pub(super) components: Arc<dyn BridgeComponents>,
    pub(super) limits: ListenerLimits,
    pub(super) lan_sockets_on_loopback: bool,
    pub(super) gate: Arc<tokio::sync::Mutex<()>>,
}

impl Exposer {
    /// Apply the rule once for this start. `false` once the start is gone
    /// (stopped, restarted or dropped), which ends the periodic recheck.
    pub(super) async fn reconcile(&self, lifecycle: u64) -> bool {
        let _one_at_a_time = self.gate.lock().await;
        let Some(slot) = self.inner.upgrade() else {
            return false;
        };
        let (want, old, handler, tls_config, port) = {
            let mut inner = slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if inner.lifecycle != lifecycle || inner.status != BridgeStatus::Ready {
                return inner.lifecycle == lifecycle && inner.status == BridgeStatus::Starting;
            }
            let port = inner.active_port;
            let Some(bridge) = inner.bridge.as_mut() else {
                return false;
            };
            let (Some(handler), Some(tls_config)) = (bridge.handler.clone(), bridge.tls_config.clone()) else {
                // No identity: nothing to pin, the LAN is never an option.
                return true;
            };
            let registry = &bridge.composed.registry;
            let want = lan_wanted(LanExposure::OnDemand, registry.pairing_open(), registry.paired_pc_count());
            if want == (bridge.bound_host == LAN_HOST) || bridge.listener.is_none() {
                return true;
            }
            (want, bridge.listener.take(), handler, tls_config, port)
        };
        if let Some(old) = old {
            old.stop().await;
        }
        let config = |lan: bool| ListenerConfig {
            host: bind_address_for(lan && !self.lan_sockets_on_loopback),
            port,
            tls: Some(Arc::clone(&tls_config)),
            limits: self.limits,
        };
        // The same port, so a paired PC's saved endpoints stay right. If the
        // port was taken in between, try the side we came from.
        let (bound_lan, listener) = match bind(config(want), Arc::clone(&handler)).await {
            Ok(listener) => (want, Some(listener)),
            Err(_) => match bind(config(!want), Arc::clone(&handler)).await {
                Ok(listener) => (!want, Some(listener)),
                Err(_) => (false, None),
            },
        };
        let live = {
            let inner = slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            inner.lifecycle == lifecycle && inner.status == BridgeStatus::Ready
        };
        if !live {
            if let Some(listener) = listener {
                listener.stop().await;
            }
            return false;
        }
        let (composed, context, stale_relay) = {
            let mut inner = slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            // Stopped in between: the new socket closes as it is dropped.
            if inner.lifecycle != lifecycle || inner.status != BridgeStatus::Ready {
                return false;
            }
            let Some(listener) = listener else {
                inner.status = BridgeStatus::Error;
                inner.last_error = Some("port_in_use");
                inner.last_error_detail = None;
                return false;
            };
            let context = inner.relay_context.clone();
            let stale_relay = if bound_lan {
                None
            } else {
                inner.relay_epoch += 1;
                inner.relay_ready = None;
                inner.relay.take()
            };
            let Some(bridge) = inner.bridge.as_mut() else {
                return false;
            };
            bridge.listener = Some(listener);
            bridge.bound_host = bind_host_for(bound_lan);
            if !bound_lan {
                bridge.composed.registry.close_pairing();
            }
            (bridge.composed.clone(), context, stale_relay)
        };
        if let Some(relay) = stale_relay {
            relay.stop();
        }
        if bound_lan {
            if let Some(context) = context {
                spawn_relay_on(&slot, self.components.as_ref(), lifecycle, context, composed);
            }
        }
        true
    }
}
