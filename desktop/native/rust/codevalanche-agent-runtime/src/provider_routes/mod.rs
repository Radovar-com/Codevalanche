//! L5a: the API-key gateway routes and the external local-server routes of
//! Codex and Claude Code. The incumbent resolves each into an isolated home
//! and a replacement child environment before the harness starts; here that
//! happens where the reservation's launch material is made (`fn2_adapter`'s
//! `acquire`), the same place the Codex account home is bound, so the actors,
//! the plan and the continuity stores all read one environment.
//!
//! L5b adds the managed `creator-local` engine through Claude Code (`engine`:
//! grant, ready wait, round lease, death watch, F-7 refusals). L5f adds Codex
//! over the same engine: its generated home, catalog and per-operation round
//! headers (`codex_managed`) and its transport error frames (`codex_frame`).
//!
//! Not ported (refused by the route table, never approximated): managed
//! `cvconn_` leases of the local, engine and account routes (the
//! configured-connection policy store), and the Codex plugin launch on the
//! local route. The API-key routes bind a `cvconn_` lease (`managed`).
pub mod claude_home;
pub mod codex_home;
pub mod engine;
pub mod env;
pub mod gateways;
pub mod launch;
pub mod managed;
pub mod codex_frame;
pub mod codex_managed;
pub mod cache_authority;
pub mod codex_budget;
pub mod harness_telemetry;
pub mod hold_local;
pub mod native_default;
