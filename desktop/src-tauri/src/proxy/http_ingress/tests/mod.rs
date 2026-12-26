//! The HTTP ingress in front of the native routes (Astra 1.31, FN-4, FN-6,
//! FN-7), moved here from the standalone `tests/rust/astra131-ingress`
//! harness and its tests from tests/chat, tests/git and tests/settings, once
//! the proxy they compiled needed the whole shell. fn4_native_ingress installs
//! the process-wide native conversation services, so it is an integration
//! test of this crate (tests/fn4_native_ingress.rs) instead.
//!
//! Since 4573255777 the proxy relays nothing to Node: where these tests once
//! expected a relay they expect the native refusal, and that nothing reached
//! the upstream that stands where Node was.
mod admission;
mod fn4_native_default;
mod fn4_native_registration;
mod fn6_ingress_http;
mod fn7_auth_ingress;
mod fn7_host_rows_ingress;
mod live_state;
mod native_dispatch;
mod native_domains;
mod native_models;
mod native_phase2;
mod native_relay;
mod native_routes;
mod native_session;
mod native_skeleton;

/// The proxy's own host capability for `origin`, as the page receives it.
fn host_capability(origin: &str) -> Option<String> {
    crate::proxy::host_capability_for_origin(origin)
}
