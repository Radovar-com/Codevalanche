//! The native state-notification stream and its sources, moved here from the
//! standalone `tests/rust/astra132-notifications` harness once the proxy it
//! compiled needed the whole shell. The harness's two host binaries, used by
//! `scripts/astra132/freshness.mjs`, stay there.
pub(super) mod scans;
mod http;
mod perf_audit_degraded_census;
mod state;
