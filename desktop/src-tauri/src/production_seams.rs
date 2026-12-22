//! The real machine behind two authority seams that tests replace.

use tauri::Manager;

/// Opens a URI through the OS, on the platforms that have an implementation.
///
/// Only ever called with `ms-settings:powersleep`, which is a constant inside
/// the power authority — nothing a renderer sends reaches it.
pub(crate) fn uri_opener() -> Option<crate::commands::authorities::power::UriOpener> {
    #[cfg(windows)]
    {
        Some(crate::commands::authorities::power::windows_uri_opener())
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Whether the Studio window has focus, which is what the `unfocused`
/// notification frequencies are about.
///
/// A window that cannot be found or cannot answer reads as NOT focused: at
/// worst the user gets a notification they did not need, where the opposite
/// default would silence the channel entirely.
pub(crate) fn focus_reader(app: tauri::AppHandle) -> crate::commands::authorities::app_shell::FocusReader {
    std::sync::Arc::new(move || {
        app.get_webview_window(crate::MAIN_STUDIO_LABEL)
            .and_then(|window| window.is_focused().ok())
            .unwrap_or(false)
    })
}
