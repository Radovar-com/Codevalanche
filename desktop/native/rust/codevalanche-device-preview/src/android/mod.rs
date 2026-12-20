//! The Android emulator pane (Node: `lib/android/*`, the `android-device`
//! route and its shutdown door). Everything that touches the machine (a
//! process, a socket, the disk, the network) is behind [`deps::Deps`] so
//! Node's own sequences can be replayed against fakes.
pub mod agent;
pub mod contracts;
pub mod deps;
#[cfg(test)]
pub(crate) mod fakes;
pub mod install;
pub mod java;
pub mod project;
pub mod proto;
pub mod real;
pub mod route;
pub mod runtime;
pub mod sdk;
pub mod service;
pub mod shutdown;
pub mod wire;
