//! Only the inspector protocol crosses the page-to-Studio bridge.
use serde_json::Value;

/// The largest IPC frame a page may relay: an annotation carries one element
/// crop as a data URL, which is well under this; anything larger is dropped
/// before it is parsed.
const MAX_INSPECTOR_MESSAGE_BYTES: usize = 4 * 1024 * 1024;

/// Installed on document creation in every tab the Studio opens. It gives the
/// annotation overlay (evaluated later with `userBrowser.evalScript`) one way
/// back to the host: `window.__codevalancheInspector.post(frame)`. The page can
/// call it too, which is no different from the preview iframe where any page
/// script can `postMessage` - the renderer treats every frame as data, and a
/// pick counts only with a press (`person_press`).
pub const INSPECTOR_RELAY_SCRIPT: &str = r#"(() => {
  if (window.__codevalancheInspector) return;
  Object.defineProperty(window, "__codevalancheInspector", {
    value: Object.freeze({
      post(payload) {
        try {
          const ipc = window.ipc;
          if (!ipc || typeof ipc.postMessage !== "function") return;
          ipc.postMessage(JSON.stringify({ kind: "inspector", payload }));
        } catch {
          // The relay is evidence-only; the page keeps running.
        }
      },
    }),
    configurable: false,
    writable: false,
  });
})();"#;

/// The one frame shape the relay accepts: `{ kind: "inspector", payload: {...} }`
/// under the size ceiling. Everything else a page posts is dropped.
pub(super) fn parse_inspector_ipc_message(body: &str) -> Option<Value> {
    if body.len() > MAX_INSPECTOR_MESSAGE_BYTES {
        return None;
    }
    let frame: Value = serde_json::from_str(body).ok()?;
    let object = frame.as_object()?;
    if object.len() != 2 || object.get("kind").and_then(Value::as_str) != Some("inspector") {
        return None;
    }
    let payload = object.get("payload")?;
    is_inspector_frame(payload).then(|| payload.clone())
}

/// Rust copy of `isCodevalanchePreviewInspectorFrameMessage`
/// (workspacePreviewInspectorProtocol.ts): the protocol marker and one of the
/// known frame types, with the fields that type needs. A page can still post a
/// well-formed frame, but no longer an arbitrary object (security review
/// 1.1.17, finding 7). Change both together.
fn is_inspector_frame(payload: &Value) -> bool {
    let Some(frame) = payload.as_object() else {
        return false;
    };
    if frame.get("__codevalanchev2PreviewInspector") != Some(&Value::Bool(true)) {
        return false;
    }
    let text = |key: &str| frame.get(key).is_some_and(Value::is_string);
    let text_or_null = |key: &str| frame.get(key).is_some_and(|v| v.is_string() || v.is_null());
    match frame.get("type").and_then(Value::as_str) {
        Some("pin_screenshot") => text("requestId") && text("pinId") && text_or_null("dataUrl"),
        Some("pin_screenshots_done") => text("requestId"),
        // A recheck never carries page text, selectors, field values or images.
        // Only a viewport (including scale) and up to eight width/height/font triples.
        Some("annotation_measurements") => {
            let triple = |value: &Value| {
                value.as_array().is_some_and(|numbers| {
                    numbers.len() == 3
                        && numbers.iter().all(|n| {
                            n.as_f64()
                                .is_some_and(|size| size > 0.0 && size <= 1_000_000.0)
                        })
                })
            };
            frame.len() == 5
                && payload["ticket"].as_str().is_some_and(|s| {
                    s.len() == 36 && s.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
                })
                && triple(&payload["viewport"])
                && payload["sizes"].as_array().is_some_and(|sizes| {
                    (1..=8).contains(&sizes.len())
                        && sizes.iter().all(|size| size.is_null() || triple(size))
                })
        }
        Some("script_blocked") => text_or_null("src"),
        Some("quiet_ready") => payload["requestId"]
            .as_str()
            .is_some_and(|id| (1..=120).contains(&id.chars().count())),
        Some("element_source") => text("pickId") && payload["sourceLocation"].is_object(),
        Some(
            "ready"
            | "element_hovered"
            | "element_selected"
            | "selection_cleared"
            | "runtime_error"
            | "preview_diagnostic"
            | "annotation_pin_clicked"
            | "toggle_annotate",
        ) => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        inspector_frame_hands_focus_to_studio, UserBrowserEvent,
    };
    use super::*;
    use serde_json::json;

    #[test]
    fn annotation_recheck_only_relays_bounded_measurements() {
        let frame = json!({"__codevalanchev2PreviewInspector":true,"type":"annotation_measurements",
            "ticket":"c10f2ca0-dad3-492f-b46a-6e52012345c0","viewport":[800,600,1.25],
            "sizes":[[80.5,32,14],null]});
        assert!(is_inspector_frame(&frame));
        assert!(!inspector_frame_hands_focus_to_studio(&frame));
        for (field, invalid) in [
            ("text", json!("private")),
            ("ticket", json!("bad")),
            ("viewport", json!([800,600,0])),
            ("sizes", json!([[1,2,"secret"]])),
            ("sizes", json!([[0,2,14]])),
            ("sizes", json!([[1,2,3,4]])),
            ("sizes", json!([null,null,null,null,null,null,null,null,null])),
        ] {
            let mut altered = frame.clone();
            altered[field] = invalid;
            assert!(!is_inspector_frame(&altered));
        }
    }

    #[test]
    fn the_chord_the_quiet_answer_and_a_late_source_reach_the_studio() {
        let frame = |fields: Value| {
            let mut frame = json!({ "__codevalanchev2PreviewInspector": true });
            frame.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            is_inspector_frame(&frame)
        };
        assert!(frame(json!({ "type": "toggle_annotate" })));
        assert!(frame(json!({ "type": "quiet_ready", "requestId": "quiet-1" })));
        assert!(frame(json!({ "type": "element_source", "pickId": "pick-1", "sourceLocation": { "fileName": "a.tsx" } })));
        assert!(!frame(json!({ "type": "quiet_ready" })));
        assert!(!frame(json!({ "type": "element_source", "pickId": "pick-1", "sourceLocation": "a.tsx" })));
    }

    /// The same cases are run on the Studio's own check.
    #[test]
    fn a_frame_passes_here_when_it_passes_in_the_studio() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/both-sides/projects.json"
        ))
        .unwrap();
        for case in cases["inspectorFrames"].as_array().unwrap() {
            let mut frame = case[0].clone();
            frame["__codevalanchev2PreviewInspector"] = json!(true);
            assert_eq!(json!(is_inspector_frame(&frame)), case[1], "{frame}");
        }
    }

    #[test]
    fn retired_recorder_events_do_not_cross_the_browser_boundary() {
        let payload = json!({"__codevalanchev2PreviewInspector":true,"type":"repro_step",
            "ticket":"c".repeat(36),"target":"button","route":[1]});
        assert!(!is_inspector_frame(&payload));
    }

    #[test]
    fn inspector_frames_are_relayed_verbatim_and_everything_else_a_page_posts_is_dropped() {
        let payload = json!({ "__codevalanchev2PreviewInspector": true, "type": "ready" });
        assert_eq!(
            parse_inspector_ipc_message(
                &json!({ "kind": "inspector", "payload": payload }).to_string()
            ),
            Some(payload.clone())
        );
        // What the tab emits is what the way to the Studio lets through.
        for pressed in [false, true] {
            let event = serde_json::to_value(UserBrowserEvent::Inspector {
                tab_id: "tab-1".to_owned(),
                payload: payload.clone(),
                pressed,
            })
            .expect("event json");
            assert_eq!(
                event,
                json!({ "type": "inspector", "tabId": "tab-1", "payload": payload, "pressed": pressed })
            );
            crate::commands::user_browser::validate_event(&event).expect("the emitted frame passes the event validator");
        }

        for hostile in [
            "not json".to_owned(),
            json!({ "kind": "agent", "payload": {} }).to_string(),
            json!({ "kind": "inspector", "payload": "text" }).to_string(),
            json!({ "kind": "inspector", "payload": [1] }).to_string(),
            json!({ "kind": "inspector", "payload": {}, "tabId": "other" }).to_string(),
            json!({ "payload": {} }).to_string(),
            format!(
                "{{\"kind\":\"inspector\",\"payload\":{{\"blob\":\"{}\"}}}}",
                "x".repeat(MAX_INSPECTOR_MESSAGE_BYTES)
            ),
        ] {
            assert_eq!(
                parse_inspector_ipc_message(&hostile),
                None,
                "accepted {}",
                &hostile[..hostile.len().min(80)]
            );
        }
        assert!(INSPECTOR_RELAY_SCRIPT.contains("__codevalancheInspector"));
        assert!(INSPECTOR_RELAY_SCRIPT.contains("kind: \"inspector\""));
    }

    #[test]
    fn a_page_cannot_relay_an_arbitrary_or_unknown_inspector_frame() {
        // Security review 1.1.17, finding 7.
        for hostile in [
            json!({ "type": "element_selected" }),
            json!({ "__codevalanchev2PreviewInspector": true }),
            json!({ "__codevalanchev2PreviewInspector": true, "type": "run_agent" }),
            json!({ "__codevalanchev2PreviewInspector": "yes", "type": "ready" }),
            json!({ "__codevalanchev2PreviewInspector": true, "type": "pin_screenshot", "requestId": "r" }),
        ] {
            let body = json!({ "kind": "inspector", "payload": hostile }).to_string();
            assert_eq!(
                parse_inspector_ipc_message(&body),
                None,
                "accepted {hostile}"
            );
        }
    }
}
