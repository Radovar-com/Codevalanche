use super::{failure, invalid_query, page, CAPABILITY_SCALARS, INVALID_QUERY, QUERY, ROOT_SCALARS};
use crate::{
    http::{
        response::AgentResponse,
        runs::{action_reply::mutations::verify_message, edge, probe_plain},
    },
    projection_legacy_strings::{ShadowStrings, StringTable},
    AgentError,
};
use codevalanche_projects::{fs::json_stringify, studio::history::parse_schema};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn rows() -> [Value; 2] {
    [
        json!({
            "runId":"run_1", "status":"running",
            "workspaceId":"w", "conversationId":null,
            "workspaceRoot":"C:/test", "workspaceRootRef":"local:C:/test",
            "legacyExtension":[{"name":"a.txt"}]
        }),
        json!({"runId":"old"}),
    ]
}

fn rejected() -> Value {
    let query = json!({"capabilityId":"😀".repeat(CAPABILITY_SCALARS + 1)});
    edge::schema(QUERY, &query, INVALID_QUERY, None, &[])
}

fn samples() -> Vec<AgentResponse> {
    vec![
        page(&[], None),
        page(&rows(), Some(&ShadowStrings::default())),
        invalid_query(&rejected()["body"]),
        failure(AgentError::new(409, "internal_code", "read failed")),
    ]
}

pub(super) fn verify(response: &Value) {
    let (actual, shapes, keys) = probe_plain(samples, None);
    let invalid = rejected();
    assert_eq!(invalid["status"], 400);
    assert_eq!(invalid["body"]["error"], "run_history_query_invalid");
    assert_eq!(
        response["invalidQuery"]["properties"]["issues"]["maxItems"],
        edge::MAX_ISSUES
    );
    assert_eq!(invalid["body"]["issues"][0]["path"], json!(["capabilityId"]));
    let cases = [
        ("success", 200, json!({"ok":true,"runs":[]})),
        ("success", 200, json!({"ok":true,"runs":rows()})),
        ("invalidQuery", 400, invalid["body"].clone()),
        ("failure", 500, json!({"ok":false,"error":"read failed","runs":[]})),
    ];
    let headers = BTreeMap::from([
        ("cache-control".to_owned(), "no-store, max-age=0".to_owned()),
        ("content-type".to_owned(), "application/json".to_owned()),
    ]);
    assert_eq!(actual.len(), cases.len());
    for (i, (kind, status, expected)) in cases.into_iter().enumerate() {
        let mut shape = shapes[i].clone();
        shape["status"] = json!(status);
        assert_eq!(response[kind], shape);
        assert_eq!(actual[i].status, status);
        assert_eq!(actual[i].headers, headers);
        assert_eq!(actual[i].body, json_stringify(&expected, false).as_bytes());
        assert_eq!(parse_schema(&shape, &expected).unwrap(), expected);
    }
    assert_eq!(
        keys,
        [
            (0, "ok"),
            (0, "runs"),
            (1, "ok"),
            (1, "runs"),
            (1, "runId"),
            (1, "status"),
            (1, "workspaceId"),
            (1, "conversationId"),
            (1, "workspaceRoot"),
            (1, "workspaceRootRef"),
            (1, "runId"),
            (2, "ok"),
            (2, "error"),
            (2, "issues"),
            (2, "code"),
            (2, "path"),
            (2, "message"),
            (3, "ok"),
            (3, "error"),
            (3, "runs"),
        ]
    );
    assert_eq!(verify_message("runs.list", samples, 20), 64);
}

#[test]
fn history_writer_matches_export_and_rejects_mutations() {
    super::verify_history();
}

#[test]
fn exact_utf16_and_damaged_rows_reach_the_reader_in_order() {
    let mut table = StringTable::default();
    let raw = concat!(
        r#"[{"runId":"first","summary":"a\ud800b"},{"runId":"","status":7},null,{},"#,
        r#"{"runId":"cached","summary":"test","confirmedAttachments":[{"name":"a.txt"}]},"#,
        r#"{"runId":"old","conversationId":7},{"runId":"last","workspaceRoot":"\udfff","extra":{"n":1}}]"#,
    );
    let input = table.decode(raw).unwrap();
    let reply = page(input.as_array().unwrap(), Some(&table.snapshot()));
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, format!(r#"{{"ok":true,"runs":{raw}}}"#).into_bytes());
}

#[test]
fn scalar_boundaries_and_issue_limit_follow_the_edge() {
    for (name, limit) in [("workspaceRoot", ROOT_SCALARS), ("capabilityId", CAPABILITY_SCALARS)] {
        let parse = |n| edge::schema(QUERY, &json!({(name): "😀".repeat(n)}), INVALID_QUERY, None, &[]);
        assert_eq!(parse(limit)["ok"], true);
        let invalid = parse(limit + 1);
        assert_eq!(invalid["ok"], false);
        assert_eq!(
            invalid_query(&invalid["body"]).body,
            json_stringify(&invalid["body"], false).as_bytes()
        );
    }
    let missing = invalid_query(&json!({}));
    assert_eq!(missing.status, 400);
    assert_eq!(
        missing.body,
        br#"{"ok":false,"error":"run_history_query_invalid","issues":[]}"#
    );
    let op = (super::operation_contract().export)();
    let shape = &op["policy"]["response"]["invalidQuery"];
    let issue = rejected()["body"]["issues"][0].clone();
    let mut body = json!({"ok":false, "error":INVALID_QUERY, "issues":vec![issue.clone(); edge::MAX_ISSUES]});
    assert_eq!(invalid_query(&body).body, json_stringify(&body, false).as_bytes());
    assert!(parse_schema(shape, &body).is_ok());
    body["issues"].as_array_mut().unwrap().push(issue);
    assert!(parse_schema(shape, &body).is_err());
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "runs.list", &[samples], 64,
    );
}
