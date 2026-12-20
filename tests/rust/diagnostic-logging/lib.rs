// Exercise the production shell logger without the platform GUI dependencies.
#[path = "../../../desktop/src-tauri/src/logging.rs"]
pub mod logging;

// This harness starts only file logging. There is no shell crash session to
// close and no GUI watchdog. Session lifecycle is tested by the shell.
mod server_error_journal {
    pub mod crash_box {
        pub fn end_session() {}
    }
}
