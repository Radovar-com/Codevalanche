//! The Studio window's placement at launch and at exit, on every system.
use super::placement;
#[cfg(target_os = "windows")]
use super::studio_placement;
#[cfg(not(target_os = "windows"))]
use super::window_memory;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Runtime, WebviewWindow};

/// Q65 at launch: apply the saved placement to the still-hidden Studio window
/// and keep saving it whenever it changes. Nothing saved (first launch):
/// today's default size and position, unchanged.
#[cfg(target_os = "windows")]
pub(super) fn restore_and_remember_placement<R: Runtime>(
    window: &WebviewWindow<R>,
    user_data_path: &Path,
    reveal_maximized: &AtomicBool,
) {
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = hwnd.0 as windows_sys::Win32::Foundation::HWND;
    let store = placement::WindowStateStore::new(user_data_path);
    // SAFETY: the Studio window, still hidden, on the UI thread `setup` runs on.
    let restored = unsafe { studio_placement::restore(hwnd, &store) };
    let expected = restored.map(|(plan, expected)| {
        reveal_maximized.store(plan.maximized, Ordering::Release);
        expected
    });
    // SAFETY: the same window, on the same thread.
    if !unsafe { studio_placement::remember(hwnd, store, expected) } {
        crate::logging::warn("window placement will not be remembered", None);
    }
}

#[cfg(not(target_os = "windows"))]
pub(super) fn restore_and_remember_placement<R: Runtime>(
    window: &WebviewWindow<R>,
    user_data_path: &Path,
    reveal_maximized: &AtomicBool,
) {
    let maximized = window_memory::restore(window, &placement::WindowStateStore::new(user_data_path));
    reveal_maximized.store(maximized, Ordering::Release);
}

/// Q65 at exit: save where the Studio window is one last time. The update
/// restart and a session end leave through the application exit, not through
/// the window closing, so this is called from both exits. The placement is
/// normally saved already, at the last change; this covers a save that failed
/// then (a file held by a scanner, say). Main thread only.
pub fn save_studio_placement<R: Runtime>(app: &AppHandle<R>, user_data_path: &Path) {
    #[cfg(target_os = "windows")]
    {
        use tauri::Manager as _;
        let Some(window) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) else {
            return;
        };
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        // SAFETY: a read of the live Studio window and a small file write.
        unsafe {
            studio_placement::save_now(
                hwnd.0 as windows_sys::Win32::Foundation::HWND,
                &placement::WindowStateStore::new(user_data_path),
            );
        }
    }
    #[cfg(not(target_os = "windows"))]
    if let Some(window) = tauri::Manager::get_webview_window(app, crate::MAIN_STUDIO_LABEL) {
        window_memory::save(&window, &placement::WindowStateStore::new(user_data_path));
    }
}
