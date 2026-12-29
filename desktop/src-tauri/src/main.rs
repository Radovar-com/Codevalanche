// Prevents a console window from opening alongside the shell on Windows release
// builds. Debug builds keep it so the boot log the bootstrap writes to stderr is
// visible while the cutover is being proven.
#![cfg_attr(all(not(debug_assertions), windows), windows_subsystem = "windows")]

fn main() {
    // Native messaging uses binary stdio. Never bootstrap a window or log to stdout.
    if let Some(code) = codevalanche_browser_bridge::try_host() {
        std::process::exit(code);
    }
    #[cfg(all(feature = "account-idle-probe", debug_assertions))]
    if !codevalanche_desktop_shell::fn7_auth::idle_probe::isolated_launch() {
        std::process::exit(2);
    }
    #[cfg(windows)]
    if !std::env::args_os().any(|arg| arg == "--test-mode")
        && codevalanche_conversations::voice::media_focus::dispatch()
    {
        return;
    }
    // Explicit offline commands never enter the desktop bootstrap or resolve a user profile.
    if let Some(status) = codevalanche_portable::dispatch() {
        std::process::exit(if status == std::process::ExitCode::SUCCESS { 0 } else { 1 });
    }
    // Opened by a click during a close: wait until that instance has left (1.1.78.1).
    codevalanche_desktop_shell::window::reopen_after_close::wait_for_closing_instance();
    codevalanche_desktop_shell::run();
}
