use super::*;
use crate::{Action, BridgeSession};
#[test]
fn the_catalog_file_parses_and_names_every_tool_once() {
    let names: std::collections::BTreeSet<_> =
        catalog().iter().filter_map(|tool| tool["name"].as_str()).collect();
    assert_eq!((catalog().len(), names.len()), (28, 28));
    assert!(names.contains(SCREENSHOT) && !summary().is_empty());
}
#[test]
fn real_browser_call_schemas_reject_unknown_fields_and_spoofing() {
    let cases = [
        (
            "browser_user_tab_open",
            json!({"url":"https://example.test/"}),
        ),
        (
            "browser_user_navigate",
            json!({"tabId":4,"url":"http://localhost:9000/"}),
        ),
        (
            "browser_user_fill_form",
            json!({"fields":[{"ref":"r1","value":"hello"},{"ref":"r2","value":false}]}),
        ),
        ("browser_user_get_text", json!({"tabId":32,"frameId":1})),
        ("browser_user_click", json!({"x":0,"y":1})),
        ("browser_user_click", json!({"ref":"r1"})),
        (
            "browser_user_wait_for",
            json!({"condition":"element","ref":"a","timeoutMs":100}),
        ),
        ("browser_user_wait_for", json!({"condition":"navigation"})),
        (
            "browser_user_screenshot",
            json!({"x":4,"y":2,"width":200,"height":120}),
        ),
        (
            "browser_user_upload_file",
            json!({"ref":"r1","path":"report.pdf"}),
        ),
    ];
    for (name, mut args) in cases {
        assert!(action(name, &args, true).is_some(), "{name}");
        args["sessionId"] = json!("fake");
        assert!(action(name, &args, true).is_none());
    }
    for (name, args) in [
        ("browser_user_javascript", json!({})),
        ("browser_open", json!({})),
        (
            "browser_user_tab_open",
            json!({"url":"chrome://extensions"}),
        ),
        (
            "browser_user_navigate",
            json!({"url":"https://user:pass@example.test/"}),
        ),
        ("browser_user_tab_close", json!({})),
        ("browser_user_tab_select", json!({"tabId":"42"})),
        ("browser_user_press_key", json!({"key":"Ctrl+V"})),
        (
            "browser_user_fill_form",
            json!({"fields":[{"ref":"abc","value":"xyz","target":"last"}]}),
        ),
        (
            "browser_user_fill_form",
            json!({"fields":[{"ref":"a","value":"x"},{"ref":"a","value":true}]}),
        ),
        ("browser_user_click", json!({"ref":"a","x":1,"y":2})),
        ("browser_user_click", json!({"x":12})),
        ("browser_user_click", json!({})),
        ("browser_user_wait_for", json!({"condition":"text"})),
        (
            "browser_user_wait_for",
            json!({"condition":"navigation","timeoutMs":40000}),
        ),
        (
            "browser_user_screenshot",
            json!({"fullPage":true,"height":12}),
        ),
        (
            "browser_user_upload_file",
            json!({"ref":"r1","name":"report.pdf","dataBase64":"ABCD"}),
        ),
        ("browser_status", Value::Null),
    ] {
        assert!(action(name, &args, true).is_none(), "{name}")
    }
    assert_eq!(action(SCREENSHOT, &json!({}), false), None);
}
#[test]
fn real_browser_mcp_host_resolves_an_enabled_tool_and_refuses_a_withheld_one() {
    use crate::host::{BridgeHost, RunOptions};
    use std::{collections::HashMap, sync::Arc};
    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let options =
        RunOptions::new(root.path(), std::env::current_exe().unwrap(), "test").enable(ENABLED);
    let mut env = options.flags.clone();
    let plan = host
        .prepare(
            options,
            Arc::new(|body, cancel| {
                assert_eq!(body["kind"], GROUP);
                assert_eq!(body["tool"], "browser_user_tab_open");
                assert_eq!(body["arguments"]["url"], "https://example.test/");
                assert!(!cancel.is_cancelled());
                Ok(json!({"content":[{"type":"text","text":"opened"}]}))
            }),
        )
        .unwrap();
    env.extend(HashMap::from([
        (
            "CODEVALANCHE_PERMISSION_URL".to_owned(),
            host.url().to_owned(),
        ),
        (
            "CODEVALANCHE_PERMISSION_TOKEN".to_owned(),
            plan.token().to_owned(),
        ),
    ]));
    let client = BridgeSession::new(&env);
    let action=client.prepare(r#"{"method":"tools/call","id":9,"params":{"name":"browser_user_tab_open","arguments":{"url":"https://example.test/"}}}"#);
    assert_eq!(
        client.execute(action).unwrap()["result"]["content"][0]["text"],
        "opened"
    );
    let refused = crate::post(
        host.url(),
        plan.token(),
        &json!({"kind":GROUP,"tool":SCREENSHOT,"arguments":{},"callId":"10"}),
    )
    .unwrap();
    assert_ne!(refused["content"][0]["text"], "opened");
    plan.cleanup().unwrap();
}
#[test]
fn real_browser_form_review_limits_escaped_json_in_utf16() {
    let form =
        |value: &str| json!({"fields":[{"ref":"a","value":value},{"ref":"b","value":value}]});
    for value in ["x".repeat(32_000), "\n".repeat(16_000), "😀".repeat(16_000)] {
        let args = form(&value);
        assert!(review_too_large(&args));
        assert!(action("browser_user_fill_form", &args, false).is_none());
    }
    let fits = form(&"ț".repeat(31_900));
    assert!(!review_too_large(&fits));
    assert_eq!(
        action("browser_user_fill_form", &fits, false),
        Some("fill_form")
    );
}

#[test]
fn real_browser_mcp_tools_are_opt_in_image_aware_and_cancellable() {
    let names = |session: &BridgeSession| {
        let Action::Reply(answer) = session.prepare(r#"{"method":"tools/list","id":9}"#) else {
            panic!()
        };
        answer["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect::<std::collections::BTreeSet<_>>()
    };
    let request = r#"{"method":"tools/call","id":5,"params":{"name":"browser_user_click","arguments":{"ref":"abc"}}}"#;
    let mut env = std::collections::HashMap::new();
    let off = BridgeSession::new(&env);
    assert!(names(&off).is_empty());
    assert!(matches!(off.prepare(request), Action::Reply(_)));
    env.insert(ENABLED.into(), "1".into());
    let on = BridgeSession::new(&env);
    assert_eq!(names(&on).len(), 27);
    assert!(!names(&on).contains(SCREENSHOT));
    let Action::Post { body, .. } = on.prepare(request) else {
        panic!()
    };
    assert_eq!(body["kind"], GROUP);
    assert_eq!(body["arguments"]["ref"], "abc");
    let Action::Cancel(cancel) =
        on.prepare(r#"{"method":"notifications/cancelled","params":{"requestId":5}}"#)
    else {
        panic!()
    };
    assert_eq!(cancel["callNonce"], body["callNonce"]);
    env.insert(IMAGES.into(), "1".into());
    let all = names(&BridgeSession::new(&env));
    assert_eq!(all.len(), 28);
    assert!(
        all.contains(SCREENSHOT) && all.contains("browser_status") && all.contains("browser_list")
    );
}
