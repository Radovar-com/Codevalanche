//! The phone bridge, in Rust (owner, 17 Dec 2026, option C).
//!
//! Port of the Node host in `desktop/bridge` (the specification, with its tests
//! in `desktop/bridge/__tests__`). Ported behaviour, not lines. Each module is
//! owned by one part of the port:
//! - `listener`: HTTPS listener, per-install TLS, bind rule, supervision (a)
//! - `pairing`, `registry`: QR, codes, signed requests, devices, revoke (b)
//! - `policy`, `events`: closed route table, run events, reconnect, deltas (c)
//! - `relay`, `push`, `audit`: relay client, Expo push, audit chain (d)
//! - `web_remote`: browser remote service (e)
//! - `compose`: the wiring of all of the above into one bridge (g)
pub mod audit;
pub mod compose;
pub mod events;
pub mod listener;
pub mod pairing;
pub mod policy;
pub mod push;
pub mod registry;
pub mod relay;
pub mod web_remote;
