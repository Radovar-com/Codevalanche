//! GET /agent/runs/[runId]/steps against the Node owners' own folds
//! (`scripts/fn3/steps-oracle.mts`): byte-exact bodies and statuses.
use codevalanche_agent_runtime::steps::route::answer;
use serde_json::Value;

#[test]
fn shell_progress_matches_the_live_renderer() {
    use codevalanche_agent_runtime::steps::fold_run_steps;
    use serde_json::json;
    let cases: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/foreground-command-progress.json")).unwrap();
    for (harness, frames) in cases.as_object().unwrap() {
        let mut events = vec![json!({"runId":"r","seq":1,"ts":"2026-10-29T09:00:00Z","kind":"run.started","payload":{}})];
        let frames = frames.as_array().unwrap();
        for (i, raw) in frames.iter().chain([&frames[2]]).enumerate() {
            let content = json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":harness,"eventType":raw["type"].as_str().unwrap_or("unknown"),"raw":raw});
            events.push(json!({"runId":"r","seq":i+2,"ts":"2026-10-29T09:00:01Z","kind":"evidence.added","payload":{"kind":"stream_json","content":content.to_string()}}));
            let snapshot = fold_run_steps(&events).unwrap();
            let steps = snapshot["steps"].as_array().unwrap();
            assert_eq!(steps.len(), 1, "{harness}: {snapshot}");
            assert_eq!(steps[0]["label"], "npm run build");
            if i == 2 {
                assert_eq!(steps[0]["status"], "running");
                assert_eq!(steps[0]["output"]["lines"], json!(["compile","link"]));
            } else if i >= 3 {
                assert_eq!(steps[0]["status"], "done");
                assert_eq!(steps[0]["output"]["lines"], json!(["finished"]));
            }
        }
    }
}

#[test]
fn acp_connection_shows_only_shell_calls() {
    use codevalanche_agent_runtime::steps::fold_run_steps;
    use serde_json::json;
    let raw = json!({"type":"session/update","update":{"sessionUpdate":"tool_call","toolCallId":"read","kind":"read","title":"Read file","rawInput":{"path":"src/a.ts"}}});
    let content = json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"acp","eventType":"session/update","raw":raw});
    let events = vec![
        json!({"runId":"r","seq":1,"ts":"2026-10-29T09:00:00Z","kind":"run.started","payload":{}}),
        json!({"runId":"r","seq":2,"ts":"2026-10-29T09:00:01Z","kind":"evidence.added","payload":{"kind":"stream_json","content":content.to_string()}}),
    ];
    assert_eq!(fold_run_steps(&events).unwrap()["steps"], json!([]));
}

fn first_difference(left: &str, right: &str) -> String {
    let at = left
        .char_indices()
        .zip(right.chars())
        .find(|((_, a), b)| a != b)
        .map(|((i, _), _)| i)
        .unwrap_or(left.len().min(right.len()));
    let from = left[..at].char_indices().rev().nth(200).map_or(0, |(i, _)| i);
    let rfrom = right[..at.min(right.len())].char_indices().rev().nth(200).map_or(0, |(i, _)| i);
    format!(
        "\n native: …{}\n   node: …{}",
        left[from..].chars().take(500).collect::<String>(),
        right[rfrom..].chars().take(500).collect::<String>()
    )
}

/// `StepsQuerySchema` refuses a `subagents` other than `summary` with the
/// route's own code and `boundRouteInputIssues`' shape: a one-value enum's
/// `invalid_value` is reported as `invalid_literal` / "Invalid literal value.".
#[test]
fn steps_route_refuses_an_unknown_subagents_view() {
    let events = vec![serde_json::json!({"v":1,"runId":"r","seq":1,"ts":"2026-10-29T09:00:00.000Z","kind":"run.started","payloadV":1,"payload":{}})];
    let (status, body) = answer(&events, "r", &[("subagents".into(), "all".into()), ("subagents".into(), "summary".into())]);
    assert_eq!(status, 400);
    assert_eq!(
        body,
        r#"{"ok":false,"error":"steps_query_invalid","issues":[{"code":"invalid_literal","path":["subagents"],"message":"Invalid literal value."}]}"#
    );
    // No run: 404 before the query is read.
    assert_eq!(answer(&[], "r", &[("subagents".into(), "all".into())]).0, 404);
}
