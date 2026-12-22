//! Part (a): the HTTPS listener, the per-install TLS identity, the bind rule
//! and supervision. Port of `desktop/bridge/host.mjs` (the runtime the shell
//! drove over a pipe) and the transport half of `server.mjs`.
//!
//! - [`BridgeHandler`]: the routes plug in here (part c); one request in, one
//!   response out, the same handler behind HTTP and HTTPS.
//! - [`bind()`] / [`RunningListener`]: the socket, its deadlines, its shutdown.
//! - [`BridgeRuntime`]: `start`, `stop`, `getState`, `openRegistry`,
//!   `openPairing`, `listDevices`, `revokeDevice`, `readAudit`, `notifyPhones`,
//!   delegating to the traits in [`components`] for the other parts.
//! - [`BlockingBridgeRuntime`]: the same, callable from the shell's threads.

pub mod after_sent;
pub mod bind;
pub mod blocking;
pub mod body;
pub mod components;
pub mod handler;
pub mod interfaces;
pub mod runtime;
pub mod server;
pub mod tls;

pub use bind::{bind_host_for, operator_bind_host, DEFAULT_BRIDGE_PORT};
pub use blocking::{BlockingBridgeRuntime, CallError};
pub use body::{read_body_limited, BodyError};
pub use components::{
    AuditReader, BridgeComponents, ComposedBridge, LanEnvelopeInput, PairingRegistry,
    PendingPairing, PushTokens, RelayLink, StartContext, TlsIdentity,
};
pub use handler::{
    health_response, json_response, BoxFuture, BridgeHandler, BridgeRequest, BridgeResponse,
    ConnectionInfo, RequestBody, ResponseBody, WithHealth,
};
pub use interfaces::{
    lan_endpoints, resolve_lan_endpoints, FixedInterfaces, InterfaceAddress, NetworkInterfaces,
    SystemInterfaces,
};
pub use runtime::{lan_wanted, BridgeRuntime, BridgeStatus, LanExposure};
pub use server::{bind, BindError, ListenerConfig, ListenerLimits, RunningListener};
pub use tls::{load_tls, resolve_tls_material, LoadedTls, TlsLoadError, TlsMaterial};
