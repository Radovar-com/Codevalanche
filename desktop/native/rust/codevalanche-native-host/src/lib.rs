//! Domain authorities shared with the desktop's in-process HTTP owners.
//! The existing kernel executable calls the same source modules.

pub mod desktop_disk_cleanup;
pub mod desktop_diagnostic_redaction;
pub mod desktop_diagnostic_zip;
pub mod desktop_diagnostic_collector;
pub mod desktop_boot_timeline;
pub mod desktop_calendar;
// The shell answers these routes in-process (native_route_rust_domains).
pub mod archive_conversations;
pub mod desktop_diagnostic_pack;
pub mod terminal_shells;
// Astra 131 moved these two modules into the route-domains crate; the FN-7
// domains keep reaching them through this library's paths.
pub use codevalanche_desktop_route_domains::{feature_flags, studio_app_ui_state};
