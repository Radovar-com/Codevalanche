//! Tab 6 (badges 6-7): the agent's cursor, click ring and field outline.
//!
//! Drawn by `user_browser_agent_overlay.js`, evaluated in an ISOLATED world of
//! the tab's main frame (DevTools `Page.createIsolatedWorld`, then
//! `Runtime.evaluate` in it), never in the page's own world: the page's scripts
//! share the DOM but not the prototypes, so they cannot patch `attachShadow`
//! or `Element.prototype` to read the agent's name out of the closed shadow
//! root. Reached only through `agent()`'s gates (this workspace's tab, on screen
//! or the run's own, still on `expectedUrl`). The rect is the one the action
//! measured (`user_browser_agent.js`); nothing here invents a position.

use std::rc::Rc;

use serde_json::{json, Value};
use webview2_com::{CallDevToolsProtocolMethodCompletedHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2};
use windows::core::PCWSTR;
use wry::WebViewExtWindows;

const OVERLAY_SCRIPT: &str = include_str!("../user_browser_agent_overlay.js");
const WORLD_NAME: &str = "codevalanche-agent-overlay";
const OVERLAY_FAILED: &str = "user_browser_agent_overlay_failed";

/// What the overlay program receives: the validated request's drawing fields only.
pub(super) fn overlay_payload(request: &Value) -> Value {
    let mut payload = json!({
        "kind": request.get("kind"), "x": request.get("x"), "y": request.get("y"),
        "width": request.get("width"), "height": request.get("height"),
        "color": request.get("color"), "reducedMotion": request.get("reducedMotion"),
    });
    if let Some(label) = request.get("label").and_then(Value::as_str) {
        payload["label"] = json!(label);
    }
    payload
}

/// The overlay program with its payload. JSON is a JavaScript expression: the
/// name arrives as a string literal and is set with `textContent` only.
pub(super) fn overlay_expression(request: &Value) -> String {
    OVERLAY_SCRIPT.replace("__OVERLAY__", &overlay_payload(request).to_string())
}

type Answer = Rc<dyn Fn(Value)>;

/// One DevTools call on this tab; the answer's JSON, or the overlay's refusal.
fn devtools(core: &ICoreWebView2, method: &str, params: Value, answer: &Answer, next: impl FnOnce(Value) + 'static) -> Result<(), &'static str> {
    let failed = Rc::clone(answer);
    let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |result, json| {
        match result.ok().and_then(|()| serde_json::from_str::<Value>(&json).ok()) {
            Some(value) => next(value),
            None => failed(json!({ "ok": false, "error": OVERLAY_FAILED })),
        }
        Ok(())
    }));
    let method: Vec<u16> = method.encode_utf16().chain(Some(0)).collect();
    let params: Vec<u16> = params.to_string().encode_utf16().chain(Some(0)).collect();
    // SAFETY: called on the UI thread that owns this WebView (as `agent` is); the
    // two buffers are NUL-terminated and outlive the call, which copies them.
    unsafe { core.CallDevToolsProtocolMethod(PCWSTR::from_raw(method.as_ptr()), PCWSTR::from_raw(params.as_ptr()), &handler) }
        .map_err(|_| OVERLAY_FAILED)
}

/// Draw once: the main frame, a fresh isolated world in it, the program there.
pub(super) fn paint(webview: &wry::WebView, request: &Value, callback: impl Fn(Value) + Send + 'static) -> Result<(), &'static str> {
    let core = webview.webview();
    let expression = overlay_expression(request);
    let answer: Answer = Rc::new(callback);
    let (world_core, evaluate_core) = (core.clone(), core.clone());
    let (world_answer, evaluate_answer) = (Rc::clone(&answer), Rc::clone(&answer));
    devtools(&core, "Page.getFrameTree", json!({}), &answer, move |tree| {
        let Some(frame_id) = tree.pointer("/frameTree/frame/id").and_then(Value::as_str).map(str::to_owned) else {
            return world_answer(json!({ "ok": false, "error": OVERLAY_FAILED }));
        };
        let params = json!({ "frameId": frame_id, "worldName": WORLD_NAME, "grantUniveralAccess": false });
        let started = devtools(&world_core, "Page.createIsolatedWorld", params, &world_answer, move |world| {
            let Some(context) = world.get("executionContextId").and_then(Value::as_i64) else {
                return evaluate_answer(json!({ "ok": false, "error": OVERLAY_FAILED }));
            };
            let params = json!({ "expression": expression, "contextId": context, "returnByValue": true, "silent": true });
            let done = Rc::clone(&evaluate_answer);
            let started = devtools(&evaluate_core, "Runtime.evaluate", params, &evaluate_answer, move |evaluated| {
                let drawn = evaluated.pointer("/result/value").and_then(Value::as_bool) == Some(true);
                done(if drawn { json!({ "ok": true, "result": { "drawn": true } }) } else { json!({ "ok": false, "error": OVERLAY_FAILED }) });
            });
            if let Err(error) = started { evaluate_answer(json!({ "ok": false, "error": error })); }
        });
        if let Err(error) = started { world_answer(json!({ "ok": false, "error": error })); }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_payload_carries_the_drawing_fields_only_and_the_name_as_a_string_literal() {
        let request = json!({ "workspaceId": "ws-a", "action": "overlay", "tabId": "tab-a", "owner": "cvo-a", "expectedUrl": "https://example.com/",
            "kind": "click", "x": 10.5, "y": 20, "width": 120, "height": 24, "color": "#d97757", "reducedMotion": true, "label": "</script>\"Opus\"" });
        let payload = overlay_payload(&request);
        assert_eq!(payload, json!({ "kind": "click", "x": 10.5, "y": 20, "width": 120, "height": 24, "color": "#d97757", "reducedMotion": true, "label": "</script>\"Opus\"" }));
        let expression = overlay_expression(&request);
        assert!(!expression.contains("__OVERLAY__"));
        assert!(expression.contains(r#""label":"</script>\"Opus\"""#));
        assert!(!overlay_payload(&json!({ "kind": "frame", "x": 0, "y": 0, "width": 1, "height": 1, "color": "#000000", "reducedMotion": false })).as_object().unwrap().contains_key("label"));
    }
}
