//! What the registry needs from the other parts of the bridge, as small traits.
//!
//! The integrator wires the real implementations: the relay epoch store and
//! relay observer (part d), the audit chain (part d), the push-token store
//! (part d) and the listener's open connections (part a).
//!
//! Every hook is called synchronously. Hooks that run while a registry write is
//! in progress (`RegistryObserver`, `RelayEpochs::revoke`, `DeviceAudit`,
//! `DeviceConnections`) must not call back into a writing method of
//! [`super::BridgeDevices`] (that would wait on the write it is part of); the
//! read-only methods (`relay_descriptors`, `list_devices`, `device_count`,
//! `pending_pairing`) are safe to call from inside them.
use std::{path::Path, sync::Arc};

use super::record::Registry;

/// Milliseconds since the Unix epoch, injectable for tests (`now` in Node).
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// `log(message, detail)`. Details never carry secrets.
pub type Logger = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

/// Persist the whole registry (Node's injectable `saveRegistry`).
pub type RegistrySaver = Arc<dyn Fn(&Path, &Registry) -> std::io::Result<()> + Send + Sync>;

/// Randomness (Node's `randomBytes` / `randomInt`), injectable for tests.
pub trait Entropy: Send + Sync {
    fn fill(&self, bytes: &mut [u8]);
    /// Uniform integer in `[0, upper)`.
    fn below(&self, upper: u32) -> u32;
}

/// The operating system's CSPRNG.
pub struct OsEntropy;

impl Entropy for OsEntropy {
    fn fill(&self, bytes: &mut [u8]) {
        use rand::RngCore;
        rand::rngs::OsRng.fill_bytes(bytes);
    }
    fn below(&self, upper: u32) -> u32 {
        use rand::Rng;
        rand::rngs::OsRng.gen_range(0..upper)
    }
}

/// What changed in the registry, for the relay (Node's `notifyRelayRegistry`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegistryEvent {
    Paired { device_id: String },
    Revoked { device_id: String },
    /// A pairing window is about to be shown with a relay route.
    PairingChanged,
}

impl RegistryEvent {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Paired { .. } => "paired",
            Self::Revoked { .. } => "revoked",
            Self::PairingChanged => "pairing_changed",
        }
    }
}

/// A relay observer (Node's `subscribeRelayRegistry` listener). Answer `false`
/// when the observer could not act on the event; Node bounded each call to
/// 2.5 s, so an implementation must bound itself the same way.
pub trait RegistryObserver: Send + Sync {
    fn registry_changed(&self, event: &RegistryEvent) -> bool;
}

/// A paired device's relay key: its id and its device secret.
#[derive(Clone, Copy, Debug)]
pub struct RelayDeviceKey<'a> {
    pub device_id: &'a str,
    pub secret: &'a str,
}

/// The open pairing window's relay key: the QR nonce and its expiry.
#[derive(Clone, Copy, Debug)]
pub struct RelayPendingKey<'a> {
    pub nonce: &'a str,
    pub expires_at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RelayKeyKind {
    Device,
    Pair,
}

/// One row of `CompanionRelayEpochs.descriptors` (`companionRelayOwner.mjs`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayDescriptor {
    pub room_id: String,
    pub device_id: String,
    pub epoch: u64,
    pub key_kind: RelayKeyKind,
    pub secret: String,
    pub expires_at_ms: Option<i64>,
}

/// The durable relay epoch store (part d, `CompanionRelayEpochs`).
pub trait RelayEpochs: Send + Sync {
    fn descriptors(
        &self,
        room_id: &str,
        devices: &[RelayDeviceKey<'_>],
        pending: Option<RelayPendingKey<'_>>,
    ) -> Result<Vec<RelayDescriptor>, String>;
    fn revoke(&self, device_id: &str) -> Result<(), String>;
}

/// One audit entry the registry appends (`auditAppend` in server.mjs).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditFields {
    pub device_id: String,
    pub route_id: &'static str,
    pub outcome: &'static str,
    /// `Some("bySelf")` when a device removed itself.
    pub decision: Option<&'static str>,
}

/// The audit chain (part d). A failed append is logged, never fatal.
pub trait DeviceAudit: Send + Sync {
    fn append(&self, entry: &AuditFields) -> Result<(), String>;
}

/// The push-token store (part d): drop a revoked device's token.
/// `Ok(true)` when a token was removed.
pub trait PushTokenRevoker: Send + Sync {
    fn revoke(&self, device_id: &str) -> Result<bool, String>;
}

/// The listener (part a): end what a revoked device still holds open
/// (`endDeviceConnections` on opus/dispozitive-17d). A held long-poll gets its
/// 401 now; an idle LAN keep-alive socket closes; a loopback socket (the
/// relay's own proxy) is left alone; another device's socket is never touched.
pub trait DeviceConnections: Send + Sync {
    fn end_device_connections(&self, device_id: &str);
}
