//! Tauri command adapters for the tab-scoped user-browser lifecycle.
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts`.
//! This module owns only exact boundary validation and response envelopes. The
//! main-thread native authority is intentionally registered later; an absent
//! authority remains the host bridge's typed `host_authority_unavailable`.

use serde_json::Value;

#[path = "tab_reply.rs"]
pub(crate) mod tab_reply;

use super::validation::{bool_field, bounded_string, enum_field, exact_object, integer_in, Checked, Refusal};

pub const PATHS: &[&str] = &[
    "userBrowser.agent",
    "userBrowser.closeTab",
    "userBrowser.createTab",
    "userBrowser.evalScript",
    "userBrowser.navigateTab",
    "userBrowser.onUserBrowserEvent",
    "userBrowser.setTabBounds",
    "userBrowser.setTabCutouts",
    "userBrowser.setTabVisibility",
    "userBrowser.traverseHistory",
];

const WORKSPACE_ID_INVALID: &str = "user_browser_workspace_id_invalid";
const TAB_ID_INVALID: &str = "user_browser_tab_id_invalid";
const URL_DENIED: &str = "user_browser_url_denied";
const BOUNDS_INVALID: &str = "user_browser_bounds_invalid";
const EVENT_INVALID: &str = "user_browser_event_invalid";
const RESULT_INVALID: &str = "user_browser_operation_failed";
const MAX_WORKSPACE_ID: usize = 160;
const MAX_TAB_ID: usize = 128;
const MAX_URL: usize = 2_048;
/// The longest page title a `titleChanged` event carries, in UTF-16 units (the
/// unit the renderer counts); the window side cuts to it before it emits.
pub const USER_BROWSER_MAX_TITLE_UTF16: usize = 512;
const MAX_TITLE: usize = USER_BROWSER_MAX_TITLE_UTF16;
/// The largest page icon a `faviconChanged` event carries, before base64. A tab
/// icon is a few KiB; a page that declares a poster as its icon shows none.
pub const USER_BROWSER_MAX_FAVICON_BYTES: usize = 65_536;
pub const USER_BROWSER_FAVICON_PREFIX: &str = "data:image/png;base64,";
/// The same limit in base64 characters (4 for every 3 bytes begun).
const MAX_FAVICON_BASE64: usize = USER_BROWSER_MAX_FAVICON_BYTES.div_ceil(3) * 4;
const MAX_BOUND: i64 = 32_768;
/// Renderer layers seen through one tab at a time; the renderer freezes the page past it.
const MAX_CUTOUTS: usize = 16;
const MAX_CUTOUT_RADIUS: i64 = 64;
/// The annotation overlay is ~60 KiB of page script; one message script rides
/// on top of it. A megabyte leaves room without accepting arbitrary bulk.
const OVERLAY_FIELDS: &[&str] = &["tabId", "script"];
const MAX_SCRIPT: usize = 1_048_576;
/// Lot E — E5 (Q89): the longest base64 a tab's screenshot may carry, the
/// base64 of the 1.5 MiB PNG budget (`window/user_browser_screenshot.rs`). The
/// sidecar's broker applies the same number
/// (`CODEVALANCHE_BROWSER_SCREENSHOT_MAX_BASE64_CHARS`).
pub const SCREENSHOT_MAX_BASE64: usize = 2_097_152;
/// Base64 of the eight PNG signature bytes: what every screenshot starts with.
const PNG_BASE64_SIGNATURE: &str = "iVBORw0KGgo";
/// #165: the longest agent scroll in CSS pixels (`BROWSER_SCROLL_AMOUNT_MAX`
/// in `lib/desktop/codevalancheDesktopBrowserTools.ts`).
const MAX_SCROLL_AMOUNT: i64 = 10_000;
/// Tab 6: the farthest an overlay box may reach, in CSS pixels, and its name's longest text.
const MAX_OVERLAY_EDGE: f64 = 100_000.0;
const MAX_OVERLAY_LABEL: usize = 64;
/// #165: the keys an agent may press, the internal loop's own list
/// (`CODEVALANCHE_SAFE_BROWSER_KEYS`, `workspacePreviewBrowserUtils.ts`).
const AGENT_KEYS: &[&str] = &[
    "Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "Backspace", "Delete", "Home", "End", "PageUp", "PageDown", "Space",
];

pub trait UserBrowserAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

fn is_identity(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

fn validate_workspace_id(value: &str) -> Checked<()> {
    is_identity(value, MAX_WORKSPACE_ID)
        .then_some(())
        .ok_or(Refusal(WORKSPACE_ID_INVALID))
}

fn validate_tab_id(value: &str) -> Checked<()> {
    is_identity(value, MAX_TAB_ID)
        .then_some(())
        .ok_or(Refusal(TAB_ID_INVALID))
}

/// Owner, 12 Oct 2026: a tab may name the conversation it belongs to (an
/// opaque id the Studio gives each conversation's tabs). Agent requests that
/// name it see and work that conversation's tabs only, on screen or not.
/// Returns how many fields it took (0 when absent).
fn validate_owner(object: &serde_json::Map<String, Value>) -> Checked<usize> {
    if !object.contains_key("owner") {
        return Ok(0);
    }
    validate_tab_id(bounded_string(object, "owner", MAX_TAB_ID, TAB_ID_INVALID)?)?;
    Ok(1)
}

fn is_navigation_url(value: &str) -> bool {
    if value == "about:blank" {
        return true;
    }
    if value.is_empty() || value.encode_utf16().count() > MAX_URL || value.contains('\0') {
        return false;
    }
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
}

fn validate_url(value: &str) -> Checked<()> {
    is_navigation_url(value)
        .then_some(())
        .ok_or(Refusal(URL_DENIED))
}

fn validate_bounds(value: &Value) -> Checked<()> {
    let object = exact_object(value, &["x", "y", "width", "height"], &[], BOUNDS_INVALID)?;
    integer_in(object, "x", 0, MAX_BOUND, BOUNDS_INVALID)?;
    integer_in(object, "y", 0, MAX_BOUND, BOUNDS_INVALID)?;
    integer_in(object, "width", 1, MAX_BOUND, BOUNDS_INVALID)?;
    integer_in(object, "height", 1, MAX_BOUND, BOUNDS_INVALID)?;
    Ok(())
}

fn validate_cutout(value: &Value) -> Checked<()> {
    let object = exact_object(value, &["x", "y", "width", "height", "radius"], &[], BOUNDS_INVALID)?;
    integer_in(object, "x", 0, MAX_BOUND, BOUNDS_INVALID)?;
    integer_in(object, "y", 0, MAX_BOUND, BOUNDS_INVALID)?;
    integer_in(object, "width", 1, MAX_BOUND, BOUNDS_INVALID)?;
    integer_in(object, "height", 1, MAX_BOUND, BOUNDS_INVALID)?;
    integer_in(object, "radius", 0, MAX_CUTOUT_RADIUS, BOUNDS_INVALID)?;
    Ok(())
}

fn validate_event_tab_id(object: &serde_json::Map<String, Value>) -> Checked<()> {
    validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, EVENT_INVALID)?)
        .map_err(|_| Refusal(EVENT_INVALID))
}

fn is_workspace_digest(value: &str) -> bool {
    value.len() == 16
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn validate_event_url(object: &serde_json::Map<String, Value>) -> Checked<&str> {
    bounded_string(object, "url", MAX_URL, EVENT_INVALID)
}

/// Validate the exact tab-scoped event frame before it reaches the Studio
/// subscription. Successful load events are observations of an admitted
/// navigation, so they may contain only the guest navigation vocabulary.
/// Denial events retain the bounded attempted URL for diagnostics.
pub fn validate_event(event: &Value) -> Checked<()> {
    let event_type = event
        .as_object()
        .and_then(|object| object.get("type"))
        .and_then(Value::as_str)
        .ok_or(Refusal(EVENT_INVALID))?;
    match event_type {
        "created" => {
            let object = exact_object(
                event,
                &["type", "tabId", "workspaceDigest"],
                &[],
                EVENT_INVALID,
            )?;
            validate_event_tab_id(object)?;
            is_workspace_digest(bounded_string(
                object,
                "workspaceDigest",
                16,
                EVENT_INVALID,
            )?)
            .then_some(())
            .ok_or(Refusal(EVENT_INVALID))
        }
        "loadStarted" | "loadFinished" | "sameDocumentNavigation" => {
            let object = exact_object(event, &["type", "tabId", "url"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            is_navigation_url(validate_event_url(object)?)
                .then_some(())
                .ok_or(Refusal(EVENT_INVALID))
        }
        "historyChanged" => {
            let object = exact_object(event, &["type", "tabId", "canGoBack", "canGoForward"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            bool_field(object, "canGoBack", EVENT_INVALID)?;
            bool_field(object, "canGoForward", EVENT_INVALID)?;
            Ok(())
        }
        "navigationDenied" | "popupDenied" | "downloadRefused" => {
            let object = exact_object(event, &["type", "tabId", "url"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            validate_event_url(object)?;
            Ok(())
        }
        "openUrlRequested" => {
            let object = exact_object(event, &["type", "tabId", "url"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            let url = validate_event_url(object)?;
            (url != "about:blank" && is_navigation_url(url))
                .then_some(())
                .ok_or(Refusal(EVENT_INVALID))
        }
        "permissionDenied" => {
            let object = exact_object(
                event,
                &["type", "tabId", "permissionKind"],
                &[],
                EVENT_INVALID,
            )?;
            validate_event_tab_id(object)?;
            integer_in(
                object,
                "permissionKind",
                i32::MIN.into(),
                i32::MAX.into(),
                EVENT_INVALID,
            )?;
            Ok(())
        }
        "boundsChanged" => {
            let object = exact_object(event, &["type", "tabId", "bounds"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            validate_bounds(object.get("bounds").ok_or(Refusal(EVENT_INVALID))?)
                .map_err(|_| Refusal(EVENT_INVALID))
        }
        "visibilityChanged" => {
            let object = exact_object(event, &["type", "tabId", "visible"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            bool_field(object, "visible", EVENT_INVALID)?;
            Ok(())
        }
        "closed" => {
            let object = exact_object(event, &["type", "tabId"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)
        }
        // Owner, 12 Oct 2026: the page named itself. Only a real http(s) page
        // reports a title (never the bootstrap `about:blank`), bounded in the
        // UTF-16 units the renderer counts.
        "titleChanged" => {
            let object = exact_object(event, &["type", "tabId", "url", "title"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            let url = validate_event_url(object)?;
            bounded_string(object, "title", MAX_TITLE, EVENT_INVALID)?;
            (url != "about:blank" && is_navigation_url(url))
                .then_some(())
                .ok_or(Refusal(EVENT_INVALID))
        }
        // The page's own icon, or an empty `icon` when it has none: a PNG only,
        // never an address the Studio would have to ask for.
        "faviconChanged" => {
            let object = exact_object(event, &["type", "tabId", "url", "icon"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            let url = validate_event_url(object)?;
            let icon = object.get("icon").and_then(Value::as_str).ok_or(Refusal(EVENT_INVALID))?;
            let shown = icon.is_empty() || icon.strip_prefix(USER_BROWSER_FAVICON_PREFIX).is_some_and(|data| {
                data.len() <= MAX_FAVICON_BASE64
                    && data.starts_with(PNG_BASE64_SIGNATURE)
                    && data.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
            });
            (shown && url != "about:blank" && is_navigation_url(url))
                .then_some(())
                .ok_or(Refusal(EVENT_INVALID))
        }
        "loadingChanged" => {
            let object = exact_object(event, &["type", "tabId", "loading"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            bool_field(object, "loading", EVENT_INVALID)?;
            Ok(())
        }
        // The overlay's frame is validated by the renderer against the
        // inspector protocol; here it only has to be an object from a tab.
        "inspector" => {
            let object = exact_object(event, &["type", "tabId", "payload", "pressed"], &[], EVENT_INVALID)?;
            validate_event_tab_id(object)?;
            bool_field(object, "pressed", EVENT_INVALID)?;
            object
                .get("payload")
                .is_some_and(Value::is_object)
                .then_some(())
                .ok_or(Refusal(EVENT_INVALID))
        }
        _ => Err(Refusal(EVENT_INVALID)),
    }
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "userBrowser.agent" => {
            let object = exact_object(request, &["workspaceId", "action"], &["tabId", "snapshotId", "ref", "text", "expectedUrl", "owner", "url", "direction", "amount", "key", "kind", "x", "y", "width", "height", "label", "color", "reducedMotion"], RESULT_INVALID)?;
            validate_workspace_id(bounded_string(object, "workspaceId", MAX_WORKSPACE_ID, WORKSPACE_ID_INVALID)?)?;
            let action = bounded_string(object, "action", 16, RESULT_INVALID)?;
            // Owner, 12 Oct 2026: the conversation whose tabs the request works (see `createTab`).
            let owner_fields = validate_owner(object)?;
            let url_fields = owner_fields + if object.contains_key("expectedUrl") {
                let url = bounded_string(object, "expectedUrl", MAX_URL, URL_DENIED)?;
                if !(url.starts_with("http://") || url.starts_with("https://")) { return Err(Refusal(URL_DENIED)); }
                1
            } else { 0 };
            match action {
                "list" if object.len() == 2 + owner_fields => Ok(()),
                "snapshot" | "screenshot" if object.len() == 3 + url_fields => validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?),
                "click" | "type" => {
                    validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
                    bounded_string(object, "snapshotId", 128, RESULT_INVALID)?;
                    let reference = bounded_string(object, "ref", 16, RESULT_INVALID)?;
                    if !reference.strip_prefix('e').is_some_and(|tail| !tail.is_empty() && tail.bytes().all(|byte| byte.is_ascii_digit())) { return Err(Refusal(RESULT_INVALID)); }
                    if action == "type" {
                        let text = object.get("text").and_then(Value::as_str).ok_or(Refusal(RESULT_INVALID))?;
                        if text.encode_utf16().count() > 32_000 || text.contains('\0') || object.len() != 6 + url_fields { return Err(Refusal(RESULT_INVALID)); }
                    } else if object.len() != 5 + url_fields { return Err(Refusal(RESULT_INVALID)); }
                    Ok(())
                }
                // #165: the tab's own navigation and history, a scroll and one key, with no element ref.
                "navigate" | "history" | "scroll" | "press" => {
                    validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
                    let amount_fields = match action {
                        "navigate" => {
                            let url = bounded_string(object, "url", MAX_URL, URL_DENIED)?;
                            if url == "about:blank" || !is_navigation_url(url) { return Err(Refusal(URL_DENIED)); }
                            0
                        }
                        "history" => { enum_field(object, "direction", &["back", "forward"], RESULT_INVALID)?; 0 }
                        "scroll" => {
                            enum_field(object, "direction", &["up", "down", "left", "right"], RESULT_INVALID)?;
                            if object.contains_key("amount") { integer_in(object, "amount", 1, MAX_SCROLL_AMOUNT, RESULT_INVALID)?; 1 } else { 0 }
                        }
                        _ => { enum_field(object, "key", AGENT_KEYS, RESULT_INVALID)?; 0 }
                    };
                    (object.len() == 4 + url_fields + amount_fields).then_some(()).ok_or(Refusal(RESULT_INVALID))
                }
                // Tab 6: the agent's cursor, ring and outline at the rect its action measured.
                // Numbers only, a colour, the app's reduced motion and an optional plain-text name.
                "overlay" => {
                    validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
                    enum_field(object, "kind", &["click", "type", "frame"], RESULT_INVALID)?;
                    for field in ["x", "y", "width", "height"] {
                        let least = if matches!(field, "width" | "height") { 0.0 } else { -MAX_OVERLAY_EDGE };
                        let value = object.get(field).and_then(Value::as_f64).ok_or(Refusal(RESULT_INVALID))?;
                        if !value.is_finite() || !(least..=MAX_OVERLAY_EDGE).contains(&value) { return Err(Refusal(RESULT_INVALID)); }
                    }
                    let color = bounded_string(object, "color", 7, RESULT_INVALID)?;
                    if color.len() != 7 || !color.starts_with('#') || !color[1..].bytes().all(|byte| byte.is_ascii_hexdigit()) { return Err(Refusal(RESULT_INVALID)); }
                    bool_field(object, "reducedMotion", RESULT_INVALID)?;
                    let label_fields = if object.contains_key("label") {
                        if bounded_string(object, "label", MAX_OVERLAY_LABEL, RESULT_INVALID)?.chars().any(char::is_control) { return Err(Refusal(RESULT_INVALID)); }
                        1
                    } else { 0 };
                    (object.len() == 10 + url_fields + label_fields).then_some(()).ok_or(Refusal(RESULT_INVALID))
                }
                _ => Err(Refusal(RESULT_INVALID)),
            }
        }
        "userBrowser.createTab" => {
            let object = exact_object(
                request,
                tab_reply::CREATE.required, tab_reply::CREATE.optional,
                WORKSPACE_ID_INVALID,
            )?;
            validate_owner(object)?;
            validate_workspace_id(bounded_string(
                object,
                "workspaceId",
                MAX_WORKSPACE_ID,
                WORKSPACE_ID_INVALID,
            )?)?;
            validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
            validate_url(bounded_string(object, "url", MAX_URL, URL_DENIED)?)?;
            validate_bounds(object.get("bounds").ok_or(Refusal(BOUNDS_INVALID))?)?;
            bool_field(object, "visible", WORKSPACE_ID_INVALID)?;
            Ok(())
        }
        "userBrowser.navigateTab" => {
            let object = exact_object(request, tab_reply::NAVIGATE.required, tab_reply::NAVIGATE.optional, TAB_ID_INVALID)?;
            validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
            validate_url(bounded_string(object, "url", MAX_URL, URL_DENIED)?)
        }
        "userBrowser.traverseHistory" => {
            let object = exact_object(request, tab_reply::TRAVERSE.required, tab_reply::TRAVERSE.optional, TAB_ID_INVALID)?;
            validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
            let direction = bounded_string(object, "direction", 7, RESULT_INVALID)?;
            matches!(direction, "back" | "forward").then_some(()).ok_or(Refusal(RESULT_INVALID))
        }
        "userBrowser.setTabBounds" => {
            let object = exact_object(request, tab_reply::BOUNDS.required, tab_reply::BOUNDS.optional, TAB_ID_INVALID)?;
            validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
            validate_bounds(object.get("bounds").ok_or(Refusal(BOUNDS_INVALID))?)
        }
        "userBrowser.setTabCutouts" => {
            let object = exact_object(request, tab_reply::CUTOUTS.required, tab_reply::CUTOUTS.optional, TAB_ID_INVALID)?;
            validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
            let cutouts = object.get("cutouts").and_then(Value::as_array).ok_or(Refusal(BOUNDS_INVALID))?;
            if cutouts.len() > MAX_CUTOUTS { return Err(Refusal(BOUNDS_INVALID)); }
            cutouts.iter().try_for_each(validate_cutout)
        }
        "userBrowser.setTabVisibility" => {
            let object = exact_object(request, tab_reply::VISIBLE.required, tab_reply::VISIBLE.optional, TAB_ID_INVALID)?;
            validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
            bool_field(object, "visible", TAB_ID_INVALID)?;
            Ok(())
        }
        "userBrowser.closeTab" => {
            let object = exact_object(request, tab_reply::CLOSE.required, tab_reply::CLOSE.optional, TAB_ID_INVALID)?;
            validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)
        }
        "userBrowser.evalScript" => {
            let object = exact_object(request, OVERLAY_FIELDS, &[], TAB_ID_INVALID)?;
            validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;
            bounded_string(object, "script", MAX_SCRIPT, RESULT_INVALID)?;
            Ok(())
        }
        "userBrowser.onUserBrowserEvent" => Err(Refusal(TAB_ID_INVALID)),
        _ => Err(Refusal(TAB_ID_INVALID)),
    }
}

fn is_lifecycle_error(value: &str) -> bool {
    tab_reply::TabError::accepts(value)
}

/// Lot E — E5 (Q89): `{ mimeType: "image/png", dataBase64 }` and nothing else,
/// the base64 well formed, a PNG, and within [`SCREENSHOT_MAX_BASE64`].
fn is_bounded_png_screenshot(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    object.len() == 2
        && object.get("mimeType").and_then(Value::as_str) == Some("image/png")
        && object.get("dataBase64").and_then(Value::as_str).is_some_and(|data| {
            data.len() <= SCREENSHOT_MAX_BASE64
                && data.len() % 4 == 0
                && data.starts_with(PNG_BASE64_SIGNATURE)
                && data
                    .trim_end_matches('=')
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/')
                && data.len() - data.trim_end_matches('=').len() <= 2
        })
}

pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    let Some(object) = response.as_object() else {
        return Err(Refusal(RESULT_INVALID));
    };
    if path == "userBrowser.agent" {
        return match object.get("ok").and_then(Value::as_bool) {
            Some(true) if object.len() == 2 && object.get("result").is_some_and(Value::is_object) => Ok(()),
            // Lot E — E5 (Q89): the one answer with a third key, a screenshot.
            Some(true)
                if object.len() == 3
                    && object.get("result").is_some_and(Value::is_object)
                    && object.get("screenshot").is_some_and(is_bounded_png_screenshot) =>
            {
                Ok(())
            }
            Some(false) if object.len() == 2 && object.get("error").and_then(Value::as_str).is_some_and(|error| error.len() <= 160 && (error.starts_with("user_browser_") || is_lifecycle_error(error))) => Ok(()),
            _ => Err(Refusal(RESULT_INVALID)),
        };
    }
    match object.get("ok").and_then(Value::as_bool) {
        Some(true) if object.len() == 1 => Ok(()),
        Some(false)
            if object.len() == 2
                && object
                    .get("error")
                    .and_then(Value::as_str)
                    .is_some_and(is_lifecycle_error) =>
        {
            Ok(())
        }
        _ => Err(Refusal(RESULT_INVALID)),
    }
}

pub fn dispatch<A: UserBrowserAuthority>(authority: &A, path: &str, request: &Value) -> Value {
    if let Err(refusal) = validate_request(path, request) {
        return refusal.to_value();
    }
    let response = authority.invoke(path, request);
    // Lot E — E5 (Q89): a picture rides only on the answer to a screenshot.
    if path == "userBrowser.agent"
        && response.get("screenshot").is_some()
        && request.get("action").and_then(Value::as_str) != Some("screenshot")
    {
        return Refusal(RESULT_INVALID).to_value();
    }
    match validate_response(path, &response) {
        Ok(()) => response,
        Err(refusal) => refusal.to_value(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct StubAuthority(Value);

    impl UserBrowserAuthority for StubAuthority {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    fn create_request() -> Value {
        json!({
            "workspaceId": "ws_1",
            "tabId": "tab_1",
            "url": "about:blank",
            "bounds": { "x": 10, "y": 20, "width": 800, "height": 600 },
            "visible": true,
        })
    }

    #[test]
    fn the_adapter_covers_the_tab_lifecycle_and_one_event_subscription() {
        assert_eq!(PATHS.len(), 10);
        assert!(PATHS.contains(&"userBrowser.traverseHistory"));
        assert!(PATHS.contains(&"userBrowser.createTab"));
        assert!(PATHS.contains(&"userBrowser.evalScript"));
        assert!(PATHS.contains(&"userBrowser.onUserBrowserEvent"));
    }

    #[test]
    fn eval_script_is_tab_scoped_and_bounded() {
        assert!(validate_request(
            "userBrowser.evalScript",
            &json!({ "tabId": "tab_1", "script": "window.__codevalancheInspector.post({})" })
        )
        .is_ok());
        for hostile in [
            json!({ "script": "1" }),
            json!({ "tabId": "tab 1", "script": "1" }),
            json!({ "tabId": "tab_1", "script": "" }),
            json!({ "tabId": "tab_1", "script": "a\u{0}b" }),
            json!({ "tabId": "tab_1", "script": "x".repeat(MAX_SCRIPT + 1) }),
            json!({ "tabId": "tab_1", "script": "1", "workspaceId": "ws_1" }),
            json!({ "tabId": "tab_1", "script": 1 }),
        ] {
            assert!(
                validate_request("userBrowser.evalScript", &hostile).is_err(),
                "accepted {}",
                hostile.to_string().chars().take(80).collect::<String>()
            );
        }
        assert_eq!(
            dispatch(
                &StubAuthority(json!({ "ok": true })),
                "userBrowser.evalScript",
                &json!({ "tabId": "tab_1", "script": "1" })
            ),
            json!({ "ok": true })
        );
    }

    #[test]
    fn inspector_events_carry_one_object_payload_for_one_tab() {
        assert!(validate_event(&json!({
            "type": "inspector",
            "tabId": "tab_1",
            "payload": { "__codevalanchev2PreviewInspector": true, "type": "ready" },
            "pressed": false,
        }))
        .is_ok());
        for hostile in [
            json!({ "type": "inspector", "tabId": "tab_1", "pressed": false }),
            json!({ "type": "inspector", "tabId": "tab_1", "payload": {} }),
            json!({ "type": "inspector", "tabId": "tab_1", "payload": {}, "pressed": "yes" }),
            json!({ "type": "inspector", "tabId": "tab_1", "payload": "ready", "pressed": false }),
            json!({ "type": "inspector", "tabId": "tab_1", "payload": [], "pressed": false }),
            json!({ "type": "inspector", "tabId": "tab 1", "payload": {}, "pressed": false }),
            json!({ "type": "inspector", "tabId": "tab_1", "payload": {}, "pressed": false, "url": "https://example.com/" }),
        ] {
            assert!(validate_event(&hostile).is_err(), "accepted {hostile}");
        }
    }

    #[test]
    fn agent_requests_are_workspace_bound_and_accept_only_snapshot_references() {
        assert!(validate_request("userBrowser.agent", &json!({ "workspaceId": "ws-a", "action": "list" })).is_ok());
        assert!(validate_request("userBrowser.agent", &json!({ "workspaceId": "ws-a", "action": "type", "tabId": "tab-a", "snapshotId": "snapshot", "ref": "e1", "text": "" })).is_ok());
        for request in [
            json!({ "action": "list" }),
            json!({ "workspaceId": "ws-a", "action": "eval", "text": "alert(1)" }),
            json!({ "workspaceId": "ws-a", "action": "click", "tabId": "tab-a", "selector": "#submit" }),
            json!({ "workspaceId": "ws-a", "action": "click", "tabId": "tab-a", "snapshotId": "s1", "ref": "#submit" }),
        ] { assert!(validate_request("userBrowser.agent", &request).is_err()); }
        let result = json!({ "ok": true, "result": { "tabs": [], "screenshotSupported": false } });
        assert_eq!(dispatch(&StubAuthority(result.clone()), "userBrowser.agent", &json!({ "workspaceId": "ws-a", "action": "list" })), result);
    }

    /// Owner, 12 Oct 2026: a tab and an agent request may name the conversation
    /// the tab belongs to, as one bounded identity; nothing else widens.
    #[test]
    fn a_conversation_owner_rides_on_create_and_agent_requests_as_one_bounded_identity() {
        let mut create = create_request();
        create["owner"] = json!("cvo-conversation-a");
        assert!(validate_request("userBrowser.createTab", &create).is_ok());
        for request in [
            json!({ "workspaceId": "ws-a", "action": "list", "owner": "cvo-a" }),
            json!({ "workspaceId": "ws-a", "action": "snapshot", "tabId": "tab-a", "owner": "cvo-a" }),
            json!({ "workspaceId": "ws-a", "action": "screenshot", "tabId": "tab-a", "expectedUrl": "https://example.com/", "owner": "cvo-a" }),
            json!({ "workspaceId": "ws-a", "action": "click", "tabId": "tab-a", "snapshotId": "s1", "ref": "e1", "owner": "cvo-a" }),
            json!({ "workspaceId": "ws-a", "action": "type", "tabId": "tab-a", "snapshotId": "s1", "ref": "e1", "text": "x", "expectedUrl": "https://example.com/", "owner": "cvo-a" }),
        ] { assert!(validate_request("userBrowser.agent", &request).is_ok(), "refused {request}"); }
        let mut hostile_create = create_request();
        hostile_create["owner"] = json!("a/b");
        for (path, request) in [
            ("userBrowser.agent", json!({ "workspaceId": "ws-a", "action": "list", "owner": "conversation a" })),
            ("userBrowser.agent", json!({ "workspaceId": "ws-a", "action": "list", "owner": "" })),
            ("userBrowser.agent", json!({ "workspaceId": "ws-a", "action": "list", "owner": 7 })),
            ("userBrowser.agent", json!({ "workspaceId": "ws-a", "action": "list", "owner": "cvo-a", "expectedUrl": "https://example.com/" })),
            ("userBrowser.agent", json!({ "workspaceId": "ws-a", "action": "snapshot", "tabId": "tab-a", "owner": "x".repeat(129) })),
            ("userBrowser.createTab", hostile_create),
        ] { assert!(validate_request(path, &request).is_err(), "accepted {request}"); }
    }

    /// #165: navigate, history, scroll and press reach the native tab as exact,
    /// bounded requests: an http(s) address, a known direction, a whole scroll
    /// within bounds, one of the internal loop's safe keys, and nothing else.
    /// Red before: every one of them was `user_browser_operation_failed`.
    #[test]
    fn navigation_history_scroll_and_press_are_exact_bounded_agent_requests() {
        let owner = "cvo-a";
        let seen = "https://example.com/a";
        for request in [
            json!({ "workspaceId": "ws-a", "action": "navigate", "tabId": "tab-a", "url": "https://example.com/b?q=1" }),
            json!({ "workspaceId": "ws-a", "action": "navigate", "tabId": "tab-a", "url": "http://127.0.0.1:3401/", "expectedUrl": seen, "owner": owner }),
            json!({ "workspaceId": "ws-a", "action": "history", "tabId": "tab-a", "direction": "back", "expectedUrl": seen }),
            json!({ "workspaceId": "ws-a", "action": "history", "tabId": "tab-a", "direction": "forward", "owner": owner }),
            json!({ "workspaceId": "ws-a", "action": "scroll", "tabId": "tab-a", "direction": "down" }),
            json!({ "workspaceId": "ws-a", "action": "scroll", "tabId": "tab-a", "direction": "left", "amount": 10_000, "expectedUrl": seen, "owner": owner }),
            json!({ "workspaceId": "ws-a", "action": "press", "tabId": "tab-a", "key": "Enter", "expectedUrl": seen }),
            json!({ "workspaceId": "ws-a", "action": "press", "tabId": "tab-a", "key": "Space", "owner": owner }),
        ] { assert!(validate_request("userBrowser.agent", &request).is_ok(), "refused {request}"); }
        for key in AGENT_KEYS {
            assert!(validate_request("userBrowser.agent", &json!({ "workspaceId": "ws-a", "action": "press", "tabId": "tab-a", "key": key })).is_ok(), "{key}");
        }
        for request in [
            json!({ "workspaceId": "ws-a", "action": "navigate", "tabId": "tab-a" }),
            json!({ "workspaceId": "ws-a", "action": "navigate", "tabId": "tab-a", "url": "file:///C:/Windows/win.ini" }),
            json!({ "workspaceId": "ws-a", "action": "navigate", "tabId": "tab-a", "url": "javascript:alert(1)" }),
            json!({ "workspaceId": "ws-a", "action": "navigate", "tabId": "tab-a", "url": "about:blank" }),
            json!({ "workspaceId": "ws-a", "action": "navigate", "tabId": "tab-a", "url": format!("https://example.com/{}", "a".repeat(2_048)) }),
            json!({ "workspaceId": "ws-a", "action": "navigate", "url": "https://example.com/" }),
            json!({ "workspaceId": "ws-a", "action": "navigate", "tabId": "tab-a", "url": "https://example.com/", "direction": "back" }),
            json!({ "workspaceId": "ws-a", "action": "history", "tabId": "tab-a", "direction": "reload" }),
            json!({ "workspaceId": "ws-a", "action": "history", "tabId": "tab-a" }),
            json!({ "workspaceId": "ws-a", "action": "history", "tabId": "tab-a", "direction": "back", "text": "x" }),
            json!({ "workspaceId": "ws-a", "action": "scroll", "tabId": "tab-a", "direction": "sideways" }),
            json!({ "workspaceId": "ws-a", "action": "scroll", "tabId": "tab-a", "direction": "down", "amount": 0 }),
            json!({ "workspaceId": "ws-a", "action": "scroll", "tabId": "tab-a", "direction": "down", "amount": 10_001 }),
            json!({ "workspaceId": "ws-a", "action": "scroll", "tabId": "tab-a", "direction": "down", "amount": 40.5 }),
            json!({ "workspaceId": "ws-a", "action": "scroll", "tabId": "tab-a", "direction": "down", "snapshotId": "s1", "ref": "e1" }),
            json!({ "workspaceId": "ws-a", "action": "press", "tabId": "tab-a", "key": "F12" }),
            json!({ "workspaceId": "ws-a", "action": "press", "tabId": "tab-a", "key": "Control+A" }),
            json!({ "workspaceId": "ws-a", "action": "press", "tabId": "tab-a", "key": "Enter", "text": "x" }),
            json!({ "workspaceId": "ws-a", "action": "press", "tabId": "tab 1", "key": "Enter" }),
            json!({ "workspaceId": "ws-a", "action": "press", "tabId": "tab-a", "key": "Enter", "expectedUrl": "file:///C:/" }),
        ] { assert!(validate_request("userBrowser.agent", &request).is_err(), "accepted {request}"); }
    }

    /// Tab 6: the overlay carries the measured rect, a colour, the app's reduced
    /// motion and at most a short plain-text name, and nothing else.
    #[test]
    fn an_overlay_request_is_a_bounded_rect_colour_and_plain_name() {
        let base = || json!({ "workspaceId": "ws-a", "action": "overlay", "tabId": "tab-a", "kind": "click", "x": 10.5, "y": -4, "width": 120, "height": 24, "color": "#d97757", "reducedMotion": false });
        let with = |key: &str, value: Value| { let mut request = base(); request[key] = value; request };
        let without = |key: &str| { let mut request = base(); request.as_object_mut().unwrap().remove(key); request };
        for request in [
            base(),
            with("label", json!("Opus 5.5")),
            with("kind", json!("type")),
            with("kind", json!("frame")),
            with("expectedUrl", json!("https://example.com/a")),
            with("owner", json!("cvo-a")),
            with("reducedMotion", json!(true)),
        ] { assert!(validate_request("userBrowser.agent", &request).is_ok(), "refused {request}"); }
        for request in [
            with("kind", json!("hover")),
            with("x", json!("10")),
            with("x", json!(100_001)),
            with("width", json!(-1)),
            with("color", json!("red")),
            with("color", json!("#12345g")),
            with("color", json!("#1234567")),
            with("reducedMotion", json!("yes")),
            with("label", json!("")),
            with("label", json!("a\nb")),
            with("label", json!("a".repeat(65))),
            with("text", json!("x")),
            with("ref", json!("e1")),
            with("tabId", json!("tab 1")),
            without("color"),
            without("reducedMotion"),
            without("height"),
        ] { assert!(validate_request("userBrowser.agent", &request).is_err(), "accepted {request}"); }
    }

    /// Lot E — E5 (Q89): the agent's picture of a tab crosses this adapter only
    /// as a bounded PNG, and only in answer to a `screenshot` request.
    #[test]
    fn a_screenshot_crosses_the_adapter_only_as_a_bounded_png_answering_a_screenshot_request() {
        let screenshot_request = json!({ "workspaceId": "ws-a", "action": "screenshot", "tabId": "tab-a", "expectedUrl": "http://127.0.0.1:3401/" });
        let snapshot_request = json!({ "workspaceId": "ws-a", "action": "snapshot", "tabId": "tab-a" });
        let png = |data: String| json!({
            "ok": true,
            "result": { "tabId": "tab-a", "width": 1200, "height": 800 },
            "screenshot": { "mimeType": "image/png", "dataBase64": data },
        });
        let small = format!("iVBORw0KGgo{}", "A".repeat(1_021));
        let answer = png(small.clone());
        assert_eq!(dispatch(&StubAuthority(answer.clone()), "userBrowser.agent", &screenshot_request), answer);
        // At the budget exactly, and one quad over it.
        let at_budget = format!("iVBORw0KGgo{}", "A".repeat(SCREENSHOT_MAX_BASE64 - 11));
        assert_eq!(at_budget.len(), SCREENSHOT_MAX_BASE64);
        assert_eq!(dispatch(&StubAuthority(png(at_budget.clone())), "userBrowser.agent", &screenshot_request)["ok"], true);
        let refused = json!({ "ok": false, "error": "user_browser_operation_failed" });
        for hostile in [
            png(format!("{at_budget}AAAA")),
            png("R0lGODlhAQABAAAAACw=".to_owned()),
            png(format!("iVBORw0KGgo{}!!", "A".repeat(1_019))),
            png(String::new()),
            json!({ "ok": true, "result": {}, "screenshot": { "mimeType": "image/jpeg", "dataBase64": small.clone() } }),
            json!({ "ok": true, "result": {}, "screenshot": { "mimeType": "image/png", "dataBase64": small.clone(), "path": "C:/x.png" } }),
            json!({ "ok": true, "result": {}, "screenshot": "iVBORw0KGgo" }),
            json!({ "ok": true, "result": {}, "screenshot": { "mimeType": "image/png", "dataBase64": small.clone() }, "extra": 1 }),
        ] {
            assert_eq!(
                dispatch(&StubAuthority(hostile.clone()), "userBrowser.agent", &screenshot_request),
                refused,
                "accepted {}",
                hostile.to_string().chars().take(120).collect::<String>()
            );
        }
        // A picture never rides on an answer to anything but a screenshot.
        assert_eq!(dispatch(&StubAuthority(answer), "userBrowser.agent", &snapshot_request), refused);
        // The two-key answers every other action gives are unchanged.
        let snapshot = json!({ "ok": true, "result": { "snapshotId": "s1" } });
        assert_eq!(dispatch(&StubAuthority(snapshot.clone()), "userBrowser.agent", &snapshot_request), snapshot);
        let failed = json!({ "ok": false, "error": "user_browser_agent_window_minimized" });
        assert_eq!(dispatch(&StubAuthority(failed.clone()), "userBrowser.agent", &screenshot_request), failed);
    }

    #[test]
    fn lifecycle_requests_are_exact_tab_scoped_values() {
        println!("\nCV_TAB_REPLIES {}", tab_reply::contract());
        assert!(validate_request("userBrowser.createTab", &create_request()).is_ok());
        assert!(validate_request(
            "userBrowser.navigateTab",
            &json!({ "tabId": "tab_1", "url": "https://example.com/" })
        )
        .is_ok());
        assert!(validate_request(
            "userBrowser.setTabBounds",
            &json!({ "tabId": "tab_1", "bounds": { "x": 0, "y": 0, "width": 1, "height": 1 } })
        )
        .is_ok());
        assert!(validate_request(
            "userBrowser.setTabVisibility",
            &json!({ "tabId": "tab_1", "visible": false })
        )
        .is_ok());
        assert!(validate_request("userBrowser.closeTab", &json!({ "tabId": "tab_1" })).is_ok());
        for hostile in [
            json!({ "workspaceId": "ws_1", "tabId": "tab_1", "url": "file:///C:/Windows", "bounds": { "x": 10, "y": 20, "width": 800, "height": 600 }, "visible": true }),
            json!({ "workspaceId": "ws_1", "tabId": "tab_1", "url": "https://example.com/", "bounds": { "x": -1, "y": 20, "width": 800, "height": 600 }, "visible": true }),
            json!({ "workspaceId": "ws_1", "tabId": "tab_1", "url": "https://example.com/", "bounds": { "x": 10, "y": 20, "width": 800.5, "height": 600 }, "visible": true }),
            json!({ "workspaceId": "ws_1", "tabId": "tab_1", "url": "https://example.com/", "bounds": { "x": 10, "y": 20, "width": 800, "height": 600 }, "visible": true, "partition": "persist:other" }),
        ] {
            assert!(
                validate_request("userBrowser.createTab", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn cutouts_are_bounded_whole_pixel_openings_of_one_tab() {
        let cutout = json!({ "x": 900, "y": 36, "width": 256, "height": 420, "radius": 12 });
        for accepted in [json!([]), json!([cutout]), json!(vec![cutout.clone(); MAX_CUTOUTS])] {
            assert!(validate_request("userBrowser.setTabCutouts", &json!({ "tabId": "tab_1", "cutouts": accepted })).is_ok());
        }
        for hostile in [
            json!({ "tabId": "tab_1" }),
            json!({ "tabId": "tab 1", "cutouts": [] }),
            json!({ "tabId": "tab_1", "cutouts": vec![cutout.clone(); MAX_CUTOUTS + 1] }),
            json!({ "tabId": "tab_1", "cutouts": [{ "x": 0, "y": 0, "width": 10, "height": 10 }] }),
            json!({ "tabId": "tab_1", "cutouts": [{ "x": 0.5, "y": 0, "width": 10, "height": 10, "radius": 0 }] }),
            json!({ "tabId": "tab_1", "cutouts": [{ "x": 0, "y": 0, "width": 0, "height": 10, "radius": 0 }] }),
            json!({ "tabId": "tab_1", "cutouts": [{ "x": 0, "y": 0, "width": 10, "height": 10, "radius": 65 }] }),
        ] {
            assert!(validate_request("userBrowser.setTabCutouts", &hostile).is_err(), "accepted {hostile}");
        }
    }

    #[test]
    fn native_history_requests_and_events_are_exact_and_tab_scoped() {
        for direction in ["back", "forward"] {
            assert!(validate_request("userBrowser.traverseHistory", &json!({ "tabId": "tab_1", "direction": direction })).is_ok());
        }
        for hostile in [
            json!({ "tabId": "tab_1", "direction": "reload" }),
            json!({ "tabId": "tab 1", "direction": "back" }),
            json!({ "tabId": "tab_1", "direction": "back", "url": "https://example.com/" }),
            json!({ "tabId": "tab_1" }),
        ] {
            assert!(validate_request("userBrowser.traverseHistory", &hostile).is_err());
        }
        assert!(validate_event(&json!({ "type": "historyChanged", "tabId": "tab_1", "canGoBack": true, "canGoForward": false })).is_ok());
        assert!(validate_event(&json!({ "type": "sameDocumentNavigation", "tabId": "tab_1", "url": "https://example.com/#section" })).is_ok());
        assert!(validate_event(&json!({ "type": "historyChanged", "tabId": "tab_1", "canGoBack": 1, "canGoForward": false })).is_err());
        assert!(validate_event(&json!({ "type": "sameDocumentNavigation", "tabId": "tab_1", "url": "file:///C:/secret" })).is_err());
    }

    #[test]
    fn dispatch_forwards_only_exact_lifecycle_envelopes() {
        let request = create_request();
        assert_eq!(
            dispatch(
                &StubAuthority(json!({ "ok": true })),
                "userBrowser.createTab",
                &request
            ),
            json!({ "ok": true })
        );
        assert_eq!(
            dispatch(
                &StubAuthority(json!({ "ok": false, "error": "user_browser_tab_not_found" })),
                "userBrowser.closeTab",
                &json!({ "tabId": "tab_1" })
            ),
            json!({ "ok": false, "error": "user_browser_tab_not_found" })
        );
        assert_eq!(
            dispatch(
                &StubAuthority(json!({ "ok": true, "tabId": "tab_1" })),
                "userBrowser.createTab",
                &request
            ),
            json!({ "ok": false, "error": "user_browser_operation_failed" })
        );
        assert_eq!(
            dispatch(
                &StubAuthority(json!({ "ok": false, "error": "unknown" })),
                "userBrowser.createTab",
                &request
            ),
            json!({ "ok": false, "error": "user_browser_operation_failed" })
        );
    }

    #[test]
    fn lifecycle_events_are_exact_and_only_successful_loads_admit_guest_navigation() {
        for event in [
            json!({ "type": "created", "tabId": "tab_1", "workspaceDigest": "0123456789abcdef" }),
            json!({ "type": "loadStarted", "tabId": "tab_1", "url": "about:blank" }),
            json!({ "type": "loadFinished", "tabId": "tab_1", "url": "https://example.com/" }),
            json!({ "type": "navigationDenied", "tabId": "tab_1", "url": "file:///C:/Windows" }),
            json!({ "type": "popupDenied", "tabId": "tab_1", "url": "codevalanche://studio" }),
            json!({ "type": "openUrlRequested", "tabId": "tab_1", "url": "https://example.com/" }),
            json!({ "type": "permissionDenied", "tabId": "tab_1", "permissionKind": 4 }),
            json!({ "type": "boundsChanged", "tabId": "tab_1", "bounds": { "x": 0, "y": 0, "width": 1, "height": 1 } }),
            json!({ "type": "visibilityChanged", "tabId": "tab_1", "visible": true }),
            json!({ "type": "closed", "tabId": "tab_1" }),
        ] {
            assert!(validate_event(&event).is_ok(), "refused {event}");
        }
        for event in [
            json!({ "type": "loadStarted", "tabId": "tab_1", "url": "file:///C:/Windows" }),
            json!({ "type": "loadFinished", "tabId": "tab_1", "url": "codevalanche://studio" }),
            json!({ "type": "openUrlRequested", "tabId": "tab_1", "url": "about:blank" }),
            json!({ "type": "closed", "tabId": "tab_1", "url": "https://example.com/" }),
        ] {
            assert!(validate_event(&event).is_err(), "accepted {event}");
        }
    }

    #[test]
    fn download_refusal_is_a_distinct_exact_tab_event() {
        let attempted_url = "https://cdn.example.test/report.csv?session_token=must-not-be-rendered";
        assert!(validate_event(&json!({
            "type": "downloadRefused",
            "tabId": "tab_1",
            "url": attempted_url,
        })).is_ok(), "a native download refusal must pass its exact event gate");

        for hostile in [
            json!({ "type": "downloadRefused", "tabId": "tab_1", "url": attempted_url, "permissionKind": 4 }),
            json!({ "type": "downloadRefused", "tabId": "tab_1" }),
            json!({ "type": "downloadRefused", "tabId": "tab 1", "url": attempted_url }),
            json!({ "type": "downloadRefused", "tabId": "tab_1", "url": "x\0y" }),
            json!({ "type": "downloadRefusal", "tabId": "tab_1", "url": attempted_url }),
        ] {
            assert!(validate_event(&hostile).is_err(), "accepted {hostile}");
        }
    }

    /// Owner, 12 Oct 2026: a page's title is an exact tab event, from an
    /// http(s) page only, bounded like the renderer bounds it.
    #[test]
    fn a_page_title_is_an_exact_bounded_tab_event_from_a_real_page() {
        assert!(validate_event(&json!({
            "type": "titleChanged", "tabId": "tab_1", "url": "https://example.com/docs", "title": "Docs — Example",
        })).is_ok());
        assert!(validate_event(&json!({
            "type": "titleChanged", "tabId": "tab_1", "url": "https://example.com/",
            "title": "t".repeat(USER_BROWSER_MAX_TITLE_UTF16),
        })).is_ok(), "a title at the bound passes");
        for hostile in [
            json!({ "type": "titleChanged", "tabId": "tab_1", "url": "https://example.com/" }),
            json!({ "type": "titleChanged", "tabId": "tab_1", "url": "https://example.com/", "title": "" }),
            json!({ "type": "titleChanged", "tabId": "tab_1", "url": "https://example.com/", "title": "a\0b" }),
            json!({ "type": "titleChanged", "tabId": "tab_1", "url": "https://example.com/", "title": 7 }),
            json!({ "type": "titleChanged", "tabId": "tab_1", "url": "https://example.com/", "title": "t".repeat(USER_BROWSER_MAX_TITLE_UTF16 + 1) }),
            json!({ "type": "titleChanged", "tabId": "tab_1", "url": "about:blank", "title": "about:blank" }),
            json!({ "type": "titleChanged", "tabId": "tab_1", "url": "file:///C:/secret", "title": "Secret" }),
            json!({ "type": "titleChanged", "tabId": "tab 1", "url": "https://example.com/", "title": "Docs" }),
            json!({ "type": "titleChanged", "tabId": "tab_1", "url": "https://example.com/", "title": "Docs", "favicon": "x" }),
        ] {
            assert!(validate_event(&hostile).is_err(), "accepted {hostile}");
        }
    }

    #[test]
    fn a_page_icon_is_an_exact_bounded_png_and_loading_is_a_yes_or_no() {
        let icon = |icon: Value| json!({ "type": "faviconChanged", "tabId": "tab_1", "url": "http://localhost:4004/", "icon": icon });
        let png = |length: usize| json!(format!("data:image/png;base64,{PNG_BASE64_SIGNATURE}{}", "A".repeat(length - PNG_BASE64_SIGNATURE.len())));
        assert!(validate_event(&icon(json!(""))).is_ok(), "a page without an icon");
        assert!(validate_event(&icon(png(MAX_FAVICON_BASE64))).is_ok(), "a picture at the bound passes");
        for refused in [
            icon(png(MAX_FAVICON_BASE64 + 4)),
            icon(json!("https://example.com/favicon.ico")),
            icon(json!("data:image/svg+xml;base64,iVBORw0KGgo")),
            icon(json!("data:image/png;base64,iVBORw0KGgo\" onerror=\"x")),
            icon(json!("data:image/png;base64,R0lGODlh")),
            icon(json!(7)),
            json!({ "type": "faviconChanged", "tabId": "tab_1", "url": "about:blank", "icon": "" }),
            json!({ "type": "faviconChanged", "tabId": "tab_1", "url": "http://localhost:4004/" }),
            json!({ "type": "loadingChanged", "tabId": "tab_1", "loading": "yes" }),
            json!({ "type": "loadingChanged", "tabId": "tab_1" }),
        ] {
            assert!(validate_event(&refused).is_err(), "{refused}");
        }
        for loading in [true, false] {
            assert!(validate_event(&json!({ "type": "loadingChanged", "tabId": "tab_1", "loading": loading })).is_ok());
        }
    }
}
