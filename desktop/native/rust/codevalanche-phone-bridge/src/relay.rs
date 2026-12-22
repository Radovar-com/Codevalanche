//! Outbound companion relay client (part d).
//!
//! Ports, with the Node files as specification:
//! - `crypto`: `cloudflare/companion/crypto.mjs` (HKDF, AES-GCM frames, fragments)
//! - `stores`: `room.mjs`, `replayStore.node.mjs`, `CompanionRelayEpochs`
//! - `owner`: owner config read + first-start provisioning (`companionRelayOwner.mjs`)
//! - `ws`: minimal RFC 6455 client over tokio-rustls
//! - `transport`: desktop role of `cloudflare/companion/transport.mjs`
//! - `adapter`: packet validation of `outboundRelay.mjs` over a bridge handler trait
//! - `reconnect`: `reconnect.mjs` (jittered backoff, wake race)
//! - `runtime`: `outboundRelayRuntime.mjs` (tombstones, capacity, reconnect, wake)
//! - `binding`: `companionRelayBinding.mjs` + the `lan`/`lan_relay` label of host.mjs
//!
//! Everything async runs on the caller's tokio runtime (multi-thread or
//! current-thread); background work is `tokio::spawn`ed, so a runtime must be
//! current when `start`/`connect` are called.

pub mod adapter;
pub mod binding;
pub mod crypto;
pub mod owner;
pub mod peer;
pub mod reconnect;
pub mod runtime;
pub mod stores;
pub mod transport;
pub mod ws;

use serde_json::Value;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::Notify;

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// A one-way cancellation flag (the `AbortSignal` of the Node code).
#[derive(Clone, Default)]
pub struct AbortSignal(Arc<(AtomicBool, Notify)>);

impl AbortSignal {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn abort(&self) {
        if !self.0 .0.swap(true, Ordering::SeqCst) {
            self.0 .1.notify_waiters();
        }
    }
    pub fn is_aborted(&self) -> bool {
        self.0 .0.load(Ordering::SeqCst)
    }
    /// Resolves once aborted (immediately if already).
    pub async fn aborted(&self) {
        loop {
            let notified = self.0 .1.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_aborted() {
                return;
            }
            notified.await;
        }
    }
}

/// Callbacks a connected channel delivers into (`onRequest`, `onCancel`, `onClose`).
#[derive(Clone)]
pub struct RelayCallbacks {
    pub on_request: Arc<dyn Fn(Value) + Send + Sync>,
    pub on_cancel: Arc<dyn Fn(String) + Send + Sync>,
    pub on_close: Arc<dyn Fn() + Send + Sync>,
}

/// An authenticated encrypted relay channel (desktop role).
pub trait RelayChannel: Send + Sync {
    /// Send one bridge response packet `{requestId,status,contentType,responseHeaders,bodyBase64}`.
    fn send(&self, response: Value) -> BoxFuture<Result<(), String>>;
    fn close(&self);
    fn revoke_device(&self, device_id: &str) -> BoxFuture<Result<(), String>>;
    fn refresh_devices(&self) -> BoxFuture<Result<(), String>>;
    /// Start delivering requests; called once the owner installed the channel.
    fn activate(&self) {}
    /// Wake check: resolves true when this socket answers a ping in time.
    /// `None` = this channel cannot be probed (wake then does nothing).
    fn probe(&self, _timeout: std::time::Duration) -> Option<BoxFuture<bool>> {
        None
    }
    /// Wall-clock ms of the last inbound frame, if known.
    fn last_activity_at(&self) -> Option<u64> {
        None
    }
}

/// Something that opens a `RelayChannel` (the encrypted transport, or a fake).
pub trait RelayConnector: Send + Sync {
    fn connect(&self, callbacks: RelayCallbacks, signal: AbortSignal) -> BoxFuture<Result<Arc<dyn RelayChannel>, String>>;
    /// The runtime tells which channel it actually keeps (`None` when it has
    /// none); a wake replacement may win or lose.
    fn adopt(&self, _channel: Option<Arc<dyn RelayChannel>>) {}
}

/// Executes one validated relay request against the local bridge and returns
/// the response packet. Errors are codes (`companion_relay_request_invalid`, ...).
pub trait RelayDispatcher: Send + Sync {
    fn dispatch(&self, packet: Value, signal: AbortSignal) -> BoxFuture<Result<Value, String>>;
    /// [`Self::dispatch`] plus what to fire once the reply frame was sent.
    fn dispatch_then(&self, packet: Value, signal: AbortSignal) -> BoxFuture<Result<(Value, Option<crate::listener::after_sent::AfterSent>), String>> {
        let answer = self.dispatch(packet, signal);
        Box::pin(async move { answer.await.map(|value| (value, None)) })
    }
    fn close(&self) {}
}

/// The private registry snapshot of relay key descriptors (devices + live QR).
pub trait RelayDeviceSource: Send + Sync {
    fn get_devices(&self) -> BoxFuture<Result<Vec<crypto::RelayDescriptor>, String>>;

    fn peers(&self) -> BoxFuture<Result<Vec<peer::Peer>, String>> {
        let devices = self.get_devices();
        Box::pin(async move {
            devices.await?.iter().map(|d| peer::Peer::companion(d).map_err(|e| e.code().to_owned())).collect()
        })
    }
}

pub(crate) fn same_channel(a: &Arc<dyn RelayChannel>, b: &Arc<dyn RelayChannel>) -> bool {
    std::ptr::eq(Arc::as_ptr(a) as *const (), Arc::as_ptr(b) as *const ())
}
