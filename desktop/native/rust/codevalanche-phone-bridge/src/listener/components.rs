//! What the runtime needs from the other parts of the port, declared here so
//! this part does not wait on them. The integrator implements these with the
//! real pairing/registry (b), routes (c), relay, push and audit (d).
//!
//! Every answer that crosses to the shell is a `serde_json::Value` in the exact
//! shape host.mjs produced, so the shell's validators keep working unchanged.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

use super::handler::{BoxFuture, BridgeHandler};
use crate::registry::RevokeAllOutcome;

/// The served identity, as far as anyone past the listener needs it: the pin
/// and the certificate. Never the key, never a path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TlsIdentity {
    pub spki_sha256: String,
    pub certificate_der: Vec<u8>,
}

/// Everything `createBridge` was given by host.mjs's `start`.
#[derive(Clone)]
pub struct StartContext {
    /// The private sidecar origin every mirrored request goes to.
    pub target: String,
    /// The shell↔sidecar capability. Secret: kept out of Debug and logs.
    pub launch_token: String,
    /// Standalone local-owner launches only; empty otherwise. Secret.
    pub session_secret: String,
    /// The native proxy capability (managed desktop launches). Secret.
    pub native_proxy_capability: Option<Value>,
    pub native_message_contract: Option<Value>,
    /// `<profile>/mobile-bridge/devices.json`.
    pub registry_path: PathBuf,
    /// `<profile>/web-remote`: while Web remote is on, old browser pairings pause.
    pub web_remote_root: PathBuf,
    /// Present exactly when the listener serves HTTPS.
    pub tls: Option<TlsIdentity>,
    /// The push-token store beside the registry, for the register/revoke routes.
    pub push: Option<Arc<dyn PushTokens>>,
}

impl std::fmt::Debug for StartContext {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("StartContext")
            .field("target", &self.target)
            .field("tls", &self.tls.as_ref().map(|tls| &tls.spki_sha256))
            .finish_non_exhaustive()
    }
}

/// A pairing window as the registry opened it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingPairing {
    pub code: String,
    pub nonce: String,
    /// Milliseconds since the epoch, the expiry the verifier enforces.
    pub expires_at: u64,
}

/// What `buildLanPairingEnvelope` is given.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LanEnvelopeInput {
    pub code: String,
    pub nonce: String,
    pub endpoints: Vec<String>,
    pub expires_at: u64,
    pub spki_sha256: String,
}

/// Part (b): the paired-device registry and pairing windows (`bridge.state`).
pub trait PairingRegistry: Send + Sync + 'static {
    /// Load the registry from disk; the number of paired devices. An error is
    /// reported as `registry_unreadable`, with a closed detail.
    fn hydrate(&self) -> BoxFuture<Result<usize, &'static str>>;
    fn device_count(&self) -> usize;
    /// Open a pairing window (replacing any open one) and return it.
    fn open_pairing(&self) -> Option<PendingPairing>;
    /// The nonce of the window currently open, if any.
    fn pending_nonce(&self) -> Option<String>;
    fn close_pairing(&self);
    /// A window is open, unredeemed and unexpired (`/health`'s `pairingOpen`).
    /// Called on the unauthenticated fast path: a memory read, nothing else.
    fn pairing_open(&self) -> bool;
    /// `buildLanPairingEnvelope`: the QR payload. None closes the window.
    fn lan_pairing_envelope(&self, input: &LanEnvelopeInput) -> Option<String>;
    /// The public device list (no secrets).
    fn list_devices(&self) -> Vec<Value>;
    /// `state.revokeDevice`: `{ok:true,deviceCount}` or a refusal envelope
    /// such as `{ok:false,error:"device_not_found"}`. Err when it threw.
    fn revoke_device(&self, device_id: &str) -> BoxFuture<Result<Value, ()>>;
    /// `renameDevice` (Devices screen, "Rename"): `{ok:true,name}` or a closed
    /// refusal (`device_id_invalid`, `device_name_invalid`, `device_not_found`,
    /// `device_registry_rename_failed`), the envelope `host_rename_device` answers.
    fn rename_device(&self, device_id: &Value, name: &Value) -> BoxFuture<Value>;
    /// `state.revokeAllDevices` ("Revoke all others"): every paired device in
    /// one durable write, each one's held connections ended and its
    /// revocation told to the relay. Err when the write failed.
    fn revoke_all_devices(&self) -> BoxFuture<Result<RevokeAllOutcome, ()>>;
    /// "Allow" on a PC waiting for approval (phase 2): `{ok:true}` or a closed
    /// refusal (`device_not_found`, `device_registry_approve_failed`).
    /// "Refuse" is `revoke_device`. A registry with no PCs finds nothing.
    fn approve_device(&self, _device_id: &str) -> BoxFuture<Value> {
        Box::pin(async { serde_json::json!({ "ok": false, "error": "device_not_found" }) })
    }
    /// May a PC pair right now (`remotePcs`)? `openPairing` then also hands
    /// out the one-line pairing key.
    fn pcs_allowed(&self) -> bool {
        false
    }
    /// Paired PCs, approved or waiting for approval (an on-demand listener
    /// stays on the LAN while there is one). A registry with no PCs: none.
    fn paired_pc_count(&self) -> usize {
        0
    }
}

/// Part (d): the tamper-evident audit chain, as the desktop reads it.
pub trait AuditReader: Send + Sync + 'static {
    /// `state.readAudit(limit)`, answered verbatim.
    fn read(&self, limit: Option<Value>) -> BoxFuture<Value>;
    /// `state.lastAuditAt`: ms since the epoch of the last entry.
    fn last_audit_at(&self) -> Option<u64>;
}

/// Part (d): the Expo push-token store and sender.
pub trait PushTokens: Send + Sync + 'static {
    /// Drop a revoked phone's token; true when one was removed.
    fn revoke(&self, device_id: &str) -> BoxFuture<Result<bool, ()>>;
    /// `notifyPhones`, whole: build, list, send, prune; the answer verbatim.
    /// Only the `paired` devices are told: a token can outlive its pairing.
    fn notify(&self, params: Value, paired: Vec<String>) -> BoxFuture<Value>;
}

/// Part (d): the outbound companion relay owned by this bridge.
pub trait RelayLink: Send + Sync + 'static {
    /// Connect. Runs in the background; never holds the LAN start up.
    fn start(&self) -> BoxFuture<Result<(), ()>>;
    /// Connected now (what makes `transport` read `lan_relay`).
    fn is_connected(&self) -> bool;
    fn stop(&self);
    /// For the pairing window with this nonce: the QR's `relay` object
    /// (`{v:1,url,roomId,pairDeviceId,epoch}`), only when prepared and
    /// connected; None keeps the plain LAN envelope.
    fn pairing_descriptor(&self, nonce: &str) -> BoxFuture<Option<Value>>;
}

/// One composed bridge: `createBridge`'s `state` and its request handler.
#[derive(Clone)]
pub struct ComposedBridge {
    pub registry: Arc<dyn PairingRegistry>,
    pub audit: Arc<dyn AuditReader>,
    pub handler: Arc<dyn BridgeHandler>,
}

/// The factory the integrator provides.
pub trait BridgeComponents: Send + Sync + 'static {
    /// `createBridge` for a transport start. Err is a closed code; anything
    /// outside host.mjs's closed set is reported as `bridge_start_failed`.
    fn compose(&self, context: &StartContext) -> Result<ComposedBridge, &'static str>;
    /// `createBridge` for registry-only work (no listener, no relay): revoke
    /// and audit reads while phone access is off.
    fn compose_offline(&self, registry_path: &Path) -> Result<ComposedBridge, &'static str>;
    /// `createPushTokenStore` beside the registry.
    fn push_tokens(&self, registry_path: &Path) -> Option<Arc<dyn PushTokens>>;
    /// Provision (first start) and build the relay link, if this desktop has
    /// one. Runs in the background after the listener is up.
    fn relay(
        &self,
        context: &StartContext,
        bridge: &ComposedBridge,
    ) -> BoxFuture<Option<Arc<dyn RelayLink>>>;
}
