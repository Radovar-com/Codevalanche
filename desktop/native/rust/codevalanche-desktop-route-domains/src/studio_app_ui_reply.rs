#[cfg(test)]
use super::string as text;
use super::{object, JsString, J as Node};
include!("configuration_wire.rs");

const MAX_ISSUES: usize = 20;
pub(super) struct Document(Node);
pub(super) struct Issues(Vec<Node>);
pub(super) struct Segments(Vec<Node>);

field!(
    Document,
    |d: Document| d.0,
    serde_json::json!({"type":"object"})
);
field!(JsString, Node::String, serde_json::json!({"type":"string"}));
field!(
    Segments,
    |s: Segments| Node::Array(s.0),
    serde_json::json!({"type":"array","items":{
        "anyOf":[{"type":"string"},{"type":"integer"}]
    }})
);
field!(
    Issues,
    |list: Issues| Node::Array(list.0.into_iter().take(MAX_ISSUES).collect()),
    serde_json::json!({"type":"array","items":Issue::schema(),"maxItems":MAX_ISSUES})
);

record!(Issue {
    code: JsString => "code",
    path: Segments => "path",
    message: JsString => "message",
});
record!(Success { ok: Flag<true> => "ok", document: Document => "studioUiState", });
record!(Error { ok: Flag<false> => "ok", message: JsString => "error", });
record!(Invalid {
    ok: Flag<false> => "ok",
    message: JsString => "error",
    issues: Issues => "issues",
});

pub(super) fn issue(code: &str, path: Vec<Node>, message: JsString) -> Node {
    Issue {
        code: super::units(code),
        path: Segments(path),
        message,
    }
    .write()
}
pub(super) fn ok(document: Node) -> Node {
    Success {
        ok: Flag,
        document: Document(document),
    }
    .write()
}
pub(super) fn error(message: &str) -> Node {
    Error {
        ok: Flag,
        message: super::units(message),
    }
    .write()
}
pub(super) fn validation_error(issues: Vec<Node>) -> Node {
    Invalid {
        ok: Flag,
        message: super::units(super::INVALID_UPDATE),
        issues: Issues(issues),
    }
    .write()
}

#[test]
fn configuration_app_state() {
    use serde_json::{json, Value};
    let path = &probe::listed("/codevalanche/studio-ui-state");
    let limits = json!({"documentBytes":super::MAX_DOCUMENT_BYTES,
        "collapsedProjectIdsItems":super::COLLAPSED_IDS,"sidebarCodePoints":super::SIDEBAR_UNITS,
        "rendererPreferenceCodePoints":super::PREFERENCE_UNITS,"rendererPreferenceUtf16":super::PREFERENCE_UNITS,"issueItems":MAX_ISSUES});
    probe::export(
        path,
        "GET",
        Value::Null,
        json!({"anyOf":[Success::schema(),Error::schema()]}),
        json!([500]),
        limits.clone(),
    );
    probe::export(
        path,
        "PATCH",
        json!({"type":"object","properties":{
            "collapsedProjectIds":{"type":"array","items":{"type":"string"}},
            "sidebarCollapsed":{"anyOf":[{"type":"boolean"},{"type":"null"}]},
            "sidebarOrganizerState":{"anyOf":[{"type":"string"},{"type":"null"}]},
            "rendererPreferences":{"type":"object"}
        }}),
        json!({"anyOf":[Success::schema(),Invalid::schema(),Error::schema()]}),
        json!([400, 500]),
        limits,
    );
    let decode = |frame: Value, status: u16, cache: bool| -> Value {
        assert_eq!(frame["status"], status);
        assert_eq!(frame["noStore"], cache);
        serde_json::from_str(frame["bodyJson"].as_str().unwrap()).unwrap()
    };
    let patch = |body: &str| {
        super::handle(
            std::path::Path::new(""),
            &[],
            &[],
            "PATCH",
            body,
            "",
            Default::default(),
        )
    };
    let mut total = probe::verify_message(
        "state",
        Success::schema,
        || {
            let doc = super::empty(&[65], &[66], "2026-01-01T00:00:00Z");
            decode(super::response(200, true, ok(doc)), 200, true)
        },
        2,
    );
    for (body, cache) in [
        ("{", false),
        ("{}", true),
        (r#"{"collapsedProjectIds":[false]}"#, true),
    ] {
        total += probe::verify_message(
            "state.invalid",
            Invalid::schema,
            || decode(patch(body), 400, cache),
            6,
        );
    }
    total += probe::verify_message(
        "state.error",
        Error::schema,
        || decode(patch(r#"{"sidebarCollapsed":null}"#), 500, true),
        2,
    );
    total += probe::verify_status(
        || super::response(200, true, ok(object(vec![]))),
        200,
        "status",
    );
    total += probe::verify_status(|| patch("{"), 400, "status");
    total += probe::verify_status(|| patch("{}"), 400, "status");
    total += probe::verify_status(|| patch(r#"{"sidebarCollapsed":null}"#), 500, "status");
    assert_eq!(total, 70);
    let frame = super::response(
        200,
        true,
        ok(object(vec![("legacy", Node::String(vec![0xd800]))])),
    );
    assert_eq!(
        frame["bodyJson"],
        r#"{"ok":true,"studioUiState":{"legacy":"\ud800"}}"#
    );
    let issues = (0..21)
        .map(|_| super::issue("invalid_type", vec![], "example"))
        .collect();
    let body = decode(
        super::response(400, true, validation_error(issues)),
        400,
        true,
    );
    assert_eq!(body["issues"].as_array().unwrap().len(), MAX_ISSUES);
}
