// Shared test facade for the same platform API consumed by the desktop shell.
pub use codevalanche_platform::{pty, DesktopPlatform, PlatformAdapter};
#[path = "../../../desktop/src-tauri/src/platform/power.rs"]
pub mod power;
#[path = "../../../desktop/src-tauri/src/platform/power_observation.rs"]
pub mod power_observation;
