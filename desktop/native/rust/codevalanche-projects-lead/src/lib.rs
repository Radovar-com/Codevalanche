//! Projects / Lead (INVENTAR §2, lot L6), ported from `lib/projects/**`.
//!
//! Pure domain code: no I/O, no clock, no process. The agent runtime supplies
//! the journal (`journal::ControlStore`) and every native effect. Each module
//! names the Node file it ports; the oracles under `scripts/fn3/projects-*`
//! run that Node code and the tests replay their vectors.
pub mod canonical;
pub mod control;
pub mod journal;
pub mod js;
