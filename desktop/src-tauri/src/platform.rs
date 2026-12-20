//! The shell adds its window-level power and long-lived child owners here.
pub use codevalanche_platform::{DesktopPlatform, PlatformAdapter, secrets};
#[path = "platform/pty.rs"]
pub mod pty;
pub(crate) use crate::contained_process as process_tree;
#[path = "platform/power.rs"]
pub mod power;
#[path = "platform/power_observation.rs"]
pub mod power_observation;
