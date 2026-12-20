//! Run events for the phone (port of `run-events-query.mjs`,
//! `run-events-paging.mjs`, `run-events-delivery.mjs` and the stream of
//! `server.mjs`), with the two performance works folded in:
//! - agent C (opus/reconectare-17d): stream resume by `Last-Event-ID`
//!   (replay or snapshot), 20 s heartbeat, per-client outbound budget
//!   (the relay reconnect policy itself is part d);
//! - agent D (opus/text-delta-17d): catalog text deltas instead of full text.

pub mod delivery;
pub mod paging;
pub mod query;
pub mod resume;
pub mod sse;
pub mod text_delta;
