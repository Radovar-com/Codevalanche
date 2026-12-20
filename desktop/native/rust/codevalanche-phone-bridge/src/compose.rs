//! Part (g): the wiring. Builds the real bridge out of the parts.
//!
//! Every part declared the traits it needed from the others; this module
//! implements each of them with the real part (or, for part d, a stand-in
//! behind a trait d implements later) and hands the listener runtime one
//! [`BridgeComponents`](crate::listener::BridgeComponents) factory:
//! [`PhoneBridgeComponents`].
//!
//! The request pipeline ([`handler::PhoneBridgeHandler`]) follows server.mjs
//! `handleRequest` step for step: `/health` (the listener, unsigned), the
//! body-less signature checks of every data route, `/pair`, route resolution,
//! the bounded body of a write, the signature over the exact received bytes,
//! the single-use claim of a write signature, `lastSeenAt`, then the
//! [`Dispatcher`](crate::policy::dispatch::Dispatcher). A revoked device's
//! requests still in flight end with a 401 at once ([`connections`]).
//!
//! Part d's pieces, wired: the audit chain ([`audit_chain::FileAuditChain`],
//! `audit-log.jsonl` beside the registry), push ([`push::ExpoPushStore`],
//! `push-tokens.json` + Expo, and the push-token route) and the outbound
//! relay ([`relay_link::BridgeRelayLink`], when
//! [`PhoneBridgeOptions::relay_origin`] is set). [`MemoryAuditChain`] and
//! [`standins::NoPush`] remain for tests and a bridge without a profile.
pub mod audit_chain;
pub mod components;
pub mod connections;
pub mod engine_http;
pub mod handler;
pub mod host_line;
pub mod push;
pub mod relay_link;
pub mod standins;
pub mod upstream_session;
pub mod web_remote;

pub use audit_chain::{AuditChain, AuditRecord, FileAuditChain, MemoryAuditChain};
pub use components::{EngineFactory, PhoneBridgeComponents, PhoneBridgeOptions};
pub use connections::DeviceConnectionTracker;
pub use engine_http::{LoopbackHttpEngine, LoopbackHttpEngineFactory};
pub use handler::PhoneBridgeHandler;
pub use push::{ExpoPushStore, PushStore};
pub use relay_link::BridgeRelayLink;
pub use standins::NoPush;
pub use upstream_session::normalize_desktop_session;
