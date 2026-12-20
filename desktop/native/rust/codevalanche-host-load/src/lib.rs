//! PC resources (BRIEF-RESURSE.md, part A): how loaded this computer is and
//! which runs weigh most, as one `HostLoadSnapshot` v1.
//!
//! - [`HostLoad`]: the service. It measures only while a watcher lease is
//!   alive (the Studio, a phone or another PC asking); with none, no thread
//!   runs and nothing is read.
//! - [`RunRegistry`]: the runs the app started, by the pid of their process,
//!   so the heaviest list can name a conversation and its run (the existing
//!   Stop takes that run; nothing here ends a process).
//! - [`pressure`]: the four signals' thresholds and hysteresis.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]
pub mod attribution;
mod host_name;
pub mod model;
mod platform;
pub mod pressure;
pub mod registry;
pub mod sampler;
pub mod snapshot;

use std::sync::Arc;

pub use host_name::system_host_name;
pub use platform::SystemProbe;
pub use registry::{RunRegistration, RunRegistry, RunTag, TitleSource};
pub use sampler::{HostLoad, Probe, Timing, UsedPaths};
pub use snapshot::{Drive, HeavyRun, HostLoadSnapshot, Level, RunKind, Signal};

impl HostLoad {
    /// The service on this computer's own probe and the app's run registry.
    pub fn system(host_name: String, used_paths: UsedPaths) -> Self {
        HostLoad::new(host_name, Arc::new(|| Box::new(SystemProbe::new()) as Box<dyn Probe>), used_paths, RunRegistry::global(), Timing::default())
    }
}
