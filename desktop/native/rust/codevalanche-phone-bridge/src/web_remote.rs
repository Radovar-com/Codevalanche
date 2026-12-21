//! Part of the Rust phone bridge; see lib.rs for the owner of this module.
//!
//! Web remote: control Codevalanche from a browser through the phone link's
//! encrypted relay (part e of the port). Specification: desktop/bridge/
//! webRemote{Service,Authority,Protocol,RunBinding,PhoneDispatch,Active}.mjs
//! and web-remote/{pairingCode,keys,account}.mjs, with their tests.
//!
//! What this module needs from the other parts is declared here as traits and
//! wired by the integrator:
//! - [`route::PhonePolicy`]: the phone's closed route table and run-start
//!   validators (part c, policy);
//! - [`phone_dispatch::PhoneUpstream`] and [`phone_dispatch::AuditSink`]: the
//!   phone's upstream calls into the engine and the audit chain (parts c/d);
//! - [`service::RelayLink`]: outbound encrypted relay links (part d);
//! - [`authority::OwnerGate`]: the compiled feature gate and the signed-in
//!   owner; [`account::AccountHttp`]: the HTTPS client for the account check.
pub mod account;
pub mod active;
pub mod authority;
pub mod codec;
pub mod keys;
pub mod native_http;
pub mod native_link;
pub mod ordered;
pub mod pairing_code;
pub mod phone_dispatch;
pub mod protocol;
pub mod route;
pub mod run_binding;
pub mod service;

pub use service::{BlockingService, OwnerService, Service, ServiceConfig};

#[cfg(test)]
mod node_vectors;
#[cfg(test)]
mod test_support;
#[cfg(test)]
mod tests_authority;
#[cfg(test)]
mod tests_binding;
#[cfg(test)]
mod tests_protocol;
#[cfg(test)]
mod tests_service;
