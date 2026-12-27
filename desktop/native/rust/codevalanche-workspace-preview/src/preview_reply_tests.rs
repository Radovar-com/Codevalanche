use super::*;
use crate::{preview_wire::probes::verify_message, ROUTES};
use serde_json::json;

fn export() -> Value {
    let op = |route: usize, method: usize, response: Value| {
        json!({
            "method":ROUTES[route].methods[method].0,"path":ROUTES[route].path,"response":response
        })
    };
    json!({
        "previewRead":op(0,0,PreviewRead::response()),
        "previewEdit":op(0,1,PreviewEdit::response()),
        "logRead":op(1,0,LogRead::response()),
        "proofRead":op(2,0,ProofRead::response()),
        "proofEdit":op(2,1,ProofEdit::response())
    })
}

fn session() -> Value {
    json!({
        "workspaceId":"w","status":"idle","url":null,"port":null,"pid":null,"logPath":"",
        "startedAt":null,"updatedAt":"2026-01-01T00:00:00Z","error":null,
        "runtimeKind":null,"sourceEntrypoint":null,"diagnostics":[{"future":true}]
    })
}

fn check(schema: &Value, status: u16, members: usize, writer: impl Fn() -> Response) -> usize {
    verify_message(schema, status, members, || {
        let response = writer();
        assert_eq!(response.headers.len(), 1);
        assert_eq!(response.headers["content-type"], "application/json");
        assert!(!response.suppress_body);
        (response.status, serde_json::from_slice(&response.encoded_body()).unwrap())
    })
}

#[test]
fn preview_reply_contract() {
    let declarations = export();
    let mut total = 0;
    for post in [false, true] {
        let preview_schema = &declarations[if post { "previewEdit" } else { "previewRead" }]["response"];
        let proof = &declarations[if post { "proofEdit" } else { "proofRead" }]["response"];
        total += check(&preview_schema["session"], 200, 3, || preview(post, "w", session()));
        total += check(&preview_schema["mismatch"], 409, 4, || mismatch(post, "w"));
        total += check(&proof["notWeb"], 200, 2, || no_web(post));
        total += check(&proof["refused"], 409, 1, || refused(post));
    }
    for (code, path) in [
        ("invalid_json", vec![]),
        ("invalid_type", vec![]),
        ("invalid_enum_value", vec!["action"]),
    ] {
        total += check(&declarations["previewEdit"]["response"]["invalid"], 400, 6, || {
            invalid(code, path.clone(), "issue".into())
        });
    }
    for reason in [None, Some("empty_log_file"), Some("missing_log_file")] {
        total += check(&declarations["logRead"]["response"]["logs"], 200, 10, || {
            logs_response(logs(
                "w",
                &session(),
                if reason.is_none() { "ok".into() } else { String::new() },
                reason,
            ))
        });
    }
    total += check(&declarations["proofRead"]["response"]["web"], 200, 4, || detected(None, session()));
    let edit = &declarations["proofEdit"]["response"];
    total += check(&edit["off"], 200, 2, disabled);
    total += check(&edit["known"], 200, 4, || known("url".into(), None));
    total += check(&edit["prepared"], 200, 4, || prepared(Some(("url".into(), Some("launch".into())))));
    total += check(&edit["unavailable"], 200, 2, || prepared(None));
    assert_eq!(total, 271);
    assert_eq!(declarations, export());
    println!("CV_PREVIEW_WEB {declarations}");
}

#[test]
fn preview_historical_replies() {
    assert_eq!(preview(false, "w", session()).body["session"], session());
    assert_eq!(
        logs_response(logs("w", &session(), String::new(), None)).body,
        json!({"ok":true,"log":"","unavailableReason":null,"launch":{
            "error":null,"launchId":null,"startedAt":null,"status":"idle","url":null,"workspaceId":"w"
        }})
    );
    assert_eq!(
        known("u".into(), None).encoded_body(),
        br#"{"ok":true,"status":"ready","launchId":null,"url":"u"}"#
    );
    assert_eq!(
        prepared(Some(("u".into(), None))).encoded_body(),
        br#"{"status":"ready","url":"u","launchId":null,"ok":true}"#
    );
    assert_eq!(prepared(None).encoded_body(), br#"{"status":"unavailable","ok":true}"#);
    assert_eq!(refused(true).body, json!({"ok":false}));
}
