//! W6-TRAY: the desktop's own doors into Codevalanche, outside its window.
//!
//! Items 21–23 of wave 6, each behind its own remote kill-switch feature id
//! (`lib/desktop/codevalancheRemoteFeatureRegistry.ts`):
//!
//! * [`tray`] (`trayIcon`) — the notification-area icon: Open, New
//!   conversation, Quick Ask, Quit, and an "agent working" state read from the
//!   power authority's activity snapshot (every live run of every harness, the
//!   same truth the keep-awake request is decided from).
//! * [`shortcut`] + [`quick_ask`] (`globalQuickAsk`) — a system-wide shortcut
//!   that opens a small Quick Ask box; what is sent there starts a new
//!   conversation in the project the Studio has open.
//! * [`deep_link`] + [`url_scheme`] (`deepLinks`) — `codevalanche://` links
//!   that bring the app forward at a project or a conversation.
//!
//! WHAT A SWITCHED-OFF FEATURE DOES: exactly what the build before it did. No
//! tray icon is created, no shortcut is registered, a link is ignored and the
//! per-user scheme registration this build wrote is removed again.
//!
//! WHAT NONE OF THEM DOES: run anything itself. They are doors. A Quick Ask is
//! handed to the Studio, which sends it through the very composer path a typed
//! message takes (same harness, same model, same approvals); a link only picks
//! which page of the Studio is on screen.

pub(crate) mod background;
pub mod deep_link;
pub(crate) mod languages;
pub mod quick_ask;
pub mod shortcut;
pub mod studio_inbox;
pub mod tray;
pub mod url_scheme;
pub mod words;

use tauri::{AppHandle, Manager, Runtime};

pub const FEATURE_TRAY_ICON: &str = "trayIcon";
pub const FEATURE_GLOBAL_QUICK_ASK: &str = "globalQuickAsk";
pub const FEATURE_DEEP_LINKS: &str = "deepLinks";

/// Whether a verified signed feed switched `feature_id` off. Read on every use
/// (one small file) so a switch-off reaches a feature that is already running.
pub fn feature_disabled(user_data_path: &std::path::Path, feature_id: &str) -> bool {
    crate::remote_features::is_codevalanche_feature_remotely_disabled(user_data_path, feature_id)
}

/// Bring the Studio window to the front: the same three calls the
/// single-instance hand-over has always made.
pub fn show_studio<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) {
        let _ = window.unminimize();
        if window.show().is_ok() {
            background::returned(app);
        }
        let _ = window.set_focus();
    }
}
