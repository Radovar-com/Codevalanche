//! Run the actual shell's pure geometry, PNG, and environment-builder tests
//! without Tauri's Linux GUI dependencies. Native Windows integration tests
//! remain in the full shell crate and must run on Windows.
#![cfg(not(windows))]
#![allow(dead_code, unused_imports)]

#[path = "../../../../desktop/src-tauri/src/window/placement.rs"]
mod placement;
#[path = "../../../../desktop/src-tauri/src/window/user_browser_screenshot.rs"]
mod user_browser_screenshot;
#[path = "../../../../desktop/src-tauri/src/contained_process.rs"]
mod contained_process;
#[path = "../../../../desktop/src-tauri/src/desktop_integration/deep_link/launch_arguments.rs"]
mod deep_link;
// launch_arguments takes the link scheme from the install identity.
#[path = "../../../../desktop/src-tauri/src/install_identity.rs"]
mod install_identity;
