//! When, and how, a tab hands the keyboard to the Studio.
use serde_json::Value;
use std::sync::atomic::Ordering;
use wry::raw_window_handle::HasWindowHandle;

/// The inspector frames after which the keyboard belongs to the Studio: a pick
/// (`element_selected`) and a pin badge asking for its composer
/// (`annotation_pin_clicked`). The Studio opens the annotation composer for
/// both, and a composer the keyboard cannot reach sent the note's first
/// keystrokes into the page instead (D6). Nothing else a page posts - and no
/// other frame - moves focus.
pub fn inspector_frame_hands_focus_to_studio(payload: &Value) -> bool {
    matches!(
        payload.get("type").and_then(Value::as_str),
        Some("element_selected") | Some("annotation_pin_clicked")
    )
}

/// Moves keyboard focus from a child tab to the Studio window that hosts it.
/// The Studio's own WebView2 answers the window's `WM_SETFOCUS` by taking
/// focus (wry's parent subclass), which is what lets the composer's DOM
/// `focus()` actually receive keys. Called on the UI thread that owns the
/// window, from the tab's message handler.
pub(super) fn hand_focus_to_studio(parent_hwnd: isize) {
    // SAFETY: `parent_hwnd` is the Studio's top-level window handle, read from
    // the live parent when the tab was created on this same UI thread. A stale
    // handle only makes SetFocus fail, which is harmless here.
    unsafe {
        windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus(parent_hwnd as windows_sys::Win32::Foundation::HWND);
    }
}

pub(super) fn raw_parent_hwnd<W: HasWindowHandle>(parent: &W) -> Option<isize> {
    match parent.window_handle().ok()?.as_raw() {
        wry::raw_window_handle::RawWindowHandle::Win32(handle) => Some(handle.hwnd.get()),
        _ => None,
    }
}

/// At most one keyboard hand-off to the Studio per tab in this window, so a
/// page cannot keep stealing focus by posting picks in a loop.
const FOCUS_HANDOFF_MIN_INTERVAL_MS: u64 = 750;

pub(super) fn focus_handoff_allowed(last_ms: &std::sync::atomic::AtomicU64) -> bool {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    let previous = last_ms.load(Ordering::Acquire);
    if previous != 0 && now.saturating_sub(previous) < FOCUS_HANDOFF_MIN_INTERVAL_MS {
        return false;
    }
    last_ms
        .compare_exchange(previous, now.max(1), Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
}
