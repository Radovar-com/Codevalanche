//! Portable verification of the shell's real readiness plan, without a GUI runtime.
#[macro_export]
macro_rules! shell_log {
    ($level:ident, $($argument:tt)*) => {{ let _ = format_args!($($argument)*); }};
}
// The data-folder names sidecar.rs resolves (483d889f1); the real constants,
// as a product build sees them.
#[path = "../../../../desktop/src-tauri/src/install_identity.rs"]
pub mod install_identity;
#[path = "../../../../desktop/src-tauri/src/update_publisher.rs"]
pub mod update_publisher;
#[path = "../../../../desktop/src-tauri/src/sidecar.rs"]
pub mod sidecar;
