//! Offline contract tests. No shell, transport, account or persistent state.
use codevalanche_desktop_shell::commands::remote_pcs::{
    dispatch, validate_request, validate_response, RemotePcsAuthority, REQUEST_INVALID, RESULT_INVALID,
};
use codevalanche_desktop_shell::host_bridge::WIRED_COMMANDS;
use serde_json::{json, Map, Value};
use std::cell::Cell;

fn corpus() -> Value {
    serde_json::from_str(include_str!("remote-pc-run-actions.json")).expect("run actions")
}

fn bridge() -> Value {
    serde_json::from_str(include_str!("bridge-execution.expected.json")).expect("bridge calls")
}

fn rows<'a>(source: &'a Value, key: &str) -> &'a [Value] {
    let values = source[key].as_array().expect(key);
    assert!(!values.is_empty(), "{key}");
    values
}

struct Probe<'a> {
    path: &'a str,
    request: &'a Value,
    response: &'a Value,
    called: Cell<bool>,
}

impl RemotePcsAuthority for Probe<'_> {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        assert!(!self.called.replace(true), "duplicate dispatch");
        assert_eq!(path, self.path);
        assert_eq!(request, self.request);
        self.response.clone()
    }
}

fn check_request(path: &str, request: &Value, refusal: Option<&str>) {
    let response = json!({"ok":false, "error":"pc_run_unknown"});
    let probe = Probe { path, request, response: &response, called: Cell::new(false) };
    let expected = match refusal {
        Some(error) => json!({"ok":false, "error":error}),
        None => response.clone(),
    };
    assert_eq!(validate_request(path, request).err().map(|error| error.code()), refusal, "{path}");
    assert_eq!(dispatch(&probe, path, request), expected, "{path}");
    assert_eq!(probe.called.get(), refusal.is_none(), "{path}");
}

fn check_response(path: &str, request: &Value, response: &Value, valid: bool) {
    let probe = Probe { path, request, response, called: Cell::new(false) };
    assert_eq!(validate_response(path, response).is_ok(), valid, "{path} {response}");
    let expected = if valid { response.clone() } else { json!({"ok":false, "error":RESULT_INVALID}) };
    assert_eq!(dispatch(&probe, path, request), expected, "{path}");
    assert!(probe.called.get());
}

#[test]
fn registered_run_actions_validate_before_dispatch() {
    let cases = corpus();
    let calls = bridge();
    assert_eq!(rows(&cases, "actions").len(), 3);
    for action in rows(&cases, "actions").iter().chain([&cases["projection"]]) {
        let path = action["path"].as_str().expect("path");
        let command = action["command"].as_str().expect("command");
        assert!(WIRED_COMMANDS.contains(&(command, path)));
        let call = &calls["methods"][path];
        assert_eq!(call["command"], command);
        let base = &call["args"]["request"];
        check_request(path, base, None);
        for key in base.as_object().expect("request").keys() {
            let mut changed = base.clone();
            changed.as_object_mut().expect("request").remove(key);
            check_request(path, &changed, Some(REQUEST_INVALID));
            changed[key] = Value::Null;
            check_request(path, &changed, Some(if key == "pcId" { "pc_id_invalid" } else { REQUEST_INVALID }));
        }
        for (changes, valid) in [
            (rows(action, "valid"), true),
            (rows(action, "invalid"), false),
            (rows(&cases, "invalidTargets"), false),
        ] {
            for change in changes {
                let mut changed = base.clone();
                changed.as_object_mut().expect("request").extend(change.as_object().expect("change").clone());
                assert_ne!(&changed, base, "inactive case: {path} {change}");
                let error = if change.get("pcId").is_some() { "pc_id_invalid" } else { REQUEST_INVALID };
                check_request(path, &changed, (!valid).then_some(error));
            }
        }
        for (field, max) in [("runId", 128), ("approvalId", 160), ("requestId", 160)] {
            if base.get(field).is_some() {
                let mut changed = base.clone();
                changed[field] = json!("x".repeat(max));
                check_request(path, &changed, None);
                changed[field] = json!("x".repeat(max + 1));
                check_request(path, &changed, Some(REQUEST_INVALID));
            }
        }
    }
}

#[test]
fn answer_limits_distinguish_scalars_utf16_and_item_counts() {
    let path = "remotePcs.answerQuestion";
    let mut request = bridge()["methods"][path]["args"]["request"].clone();
    for extra in [0, 1] {
        let error = (extra == 1).then_some(REQUEST_INVALID);
        let many: Map<String, Value> = (0..20 + extra)
            .map(|n| (n.to_string(), json!({"freeText":"x"})))
            .collect();
        for answers in [
            Value::Object(many),
            json!({"q":{"selectedOptionIds":vec!["x"; 50 + extra]}}),
            json!({("😀".repeat(160 + extra)):{"freeText":"x"}}),
            json!({"q":{"selectedOptionIds":["😀".repeat(80) + &"x".repeat(extra)]}}),
            json!({"q":{"freeText":"😀".repeat(5000) + &"x".repeat(extra)}}),
        ] {
            request["answers"] = answers;
            check_request(path, &request, error);
        }
    }
}

#[test]
fn write_and_follow_results_are_closed_at_dispatch() {
    let cases = corpus();
    let calls = bridge();
    let existing: Value = serde_json::from_str(include_str!("remote-pcs-result-parity.json")).expect("results");
    for action in rows(&cases, "actions").iter().chain([&cases["projection"]]) {
        let path = action["path"].as_str().expect("path");
        let request = &calls["methods"][path]["args"]["request"];
        let follow = path == "remotePcs.followRun";
        let family = if follow { "Follow" } else { "Write" };
        for (prefix, valid) in [("valid", true), ("invalid", false)] {
            for response in rows(&existing, &format!("{prefix}{family}Results")) {
                check_response(path, request, response, valid);
            }
            if follow && valid {
                for response in rows(&cases, "followEnds") {
                    check_response(path, request, response, true);
                }
            } else if !follow {
                for response in rows(&cases, &format!("{prefix}Results")) {
                    check_response(path, request, response, valid);
                }
            }
        }
    }
}

#[test]
fn pending_write_requires_boolean_false() {
    let cases = corpus();
    let calls = bridge();
    for action in rows(&cases, "actions") {
        let path = action["path"].as_str().expect("path");
        let request = &calls["methods"][path]["args"]["request"];
        for response in rows(&cases, "invalidPendingFlags") {
            check_response(path, request, response, false);
        }
    }
}
