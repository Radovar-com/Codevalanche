//! Bringing the app back to the front when a sign-in in the browser ends.
use std::sync::Arc;

use serde_json::Value;

use super::StateSink;

/// Whether this frame ends a sign-in the person was finishing in the browser,
/// so the app comes back to the front by itself: signed in, or with the reason
/// it did not work. A boot restore, a Guest choice, a cancel in the app and a
/// browser that nobody came back from never take the screen.
pub fn ends_browser_sign_in(frame: &Value) -> bool {
    let text = |key: &str| frame.get(key).and_then(Value::as_str);
    matches!(text("mode"), Some("signin" | "signup" | "google" | "apple" | "github"))
        && match text("phase") {
            Some("success") => true,
            Some("error") => text("errorCode") != Some("timeout"),
            _ => false,
        }
}

/// `sink`, then `raise` once the frame that ends a browser sign-in is out.
pub fn raising_state_sink(sink: StateSink, raise: Arc<dyn Fn() + Send + Sync>) -> StateSink {
    Arc::new(move |frame: Value| {
        let back = ends_browser_sign_in(&frame);
        sink(frame);
        if back {
            raise();
        }
    })
}
