//! GET /agent/runs/[runId]/steps: byte-exact bodies and statuses. The screen answers the same cases in
//! `tests/contracts/run-steps-shared-cases.test.mts`.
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

#[test]
fn question_history_keeps_late_choices_and_one_free_text() {
    use codevalanche_agent_control::questions::{valid_answers, valid_definition, MAX_OPTIONS};
    use serde_json::json;

    let event = |seq: usize, kind: &str, payload: Value| {
        json!({
            "v": 1, "seq": seq, "runId": "r", "ts": "2026-10-13T08:00:00.000Z",
            "kind": kind, "payloadV": 1, "payload": payload
        })
    };
    let options = |count: usize| {
        (1..=count)
            .map(|n| json!({"id": format!("o{n}"), "label": format!("Choice {n}")}))
            .collect::<Vec<_>>()
    };
    assert_eq!(MAX_OPTIONS, 20);
    for (count, selected, free) in [
        (12, vec![12], ""),
        (13, vec![13], ""),
        (20, vec![20], ""),
        (20, vec![20, 1, 13], ""),
        (20, (1..=20).rev().collect(), "Other"),
    ] {
        let questions = json!([{
            "id": "q", "prompt": "Which?", "options": options(count),
            "multiSelect": selected.len() > 1, "allowOther": true
        }]);
        let ids: Vec<_> = selected.iter().map(|n| format!("o{n}")).collect();
        let mut answers = json!({"q": {"selectedOptionIds": ids}});
        if !free.is_empty() {
            answers["q"]["freeText"] = json!(free);
        }
        assert!(valid_definition(&questions));
        assert!(valid_answers(&questions, &answers));
        let events = [
            event(1, "run.started", json!({})),
            event(2, "user_question.requested", json!({
                "requestId": "ask", "toolCallId": "tc", "providerId": "external-agent",
                "expiresAt": "2026-10-13T09:00:00.000Z", "questions": questions
            })),
            event(3, "user_question.answered", json!({
                "requestId": "ask", "toolCallId": "tc", "providerId": "external-agent",
                "answers": answers
            })),
            event(4, "run.finished", json!({"status": "finished"})),
        ];
        let (status, body) = answer(&events, "r", &[]);
        assert_eq!(status, 200);
        let body: Value = serde_json::from_str(&body).unwrap();
        let step = &body["steps"]["steps"][0];
        let labels: Vec<_> = (1..=count).map(|n| format!("Choice {n}")).collect();
        let mut expected: Vec<_> = (1..=count)
            .filter(|n| selected.contains(n))
            .map(|n| format!("Choice {n}"))
            .collect();
        if !free.is_empty() {
            expected.push(free.to_owned());
        }
        assert_eq!(step["kind"], "question");
        assert_eq!(step["status"], "done");
        assert_eq!(step["questions"][0]["answer"], json!(expected));
        assert_eq!(step["questions"][0]["options"], json!(labels));
    }
    let oversized = json!([{"id": "q", "prompt": "Which?", "options": options(21)}]);
    assert!(!valid_definition(&oversized));
    // A malformed historical event must still be bounded when read without live validation.
    let malformed = [
        event(1, "run.started", json!({})),
        event(2, "user_question.requested", json!({"requestId": "ask", "questions": oversized})),
    ];
    let (status, body) = answer(&malformed, "r", &[]);
    assert_eq!(status, 200);
    let body: Value = serde_json::from_str(&body).unwrap();
    let row = &body["steps"]["steps"][0]["questions"][0];
    assert_eq!(row["options"].as_array().unwrap().len(), MAX_OPTIONS);
    assert_eq!(row["options"][19], "Choice 20");
    assert_eq!(row.get("answer"), Some(&Value::Null));
}

/// The same journals and the same agreed answers as the window's own fold
/// (`tests/contracts/run-steps-shared-cases.test.mts`): every harness, the
/// bounds, forty mixed journals and the ones neither side can fold.
#[test]
fn every_shared_journal_gives_the_rows_the_window_shows() {
    // The file cuts its invented keys so that no key-shaped text is stored.
    let cases = include_str!("../../../../../tests/fixtures/fn3-agent-runtime/steps-node.json").replace("{{+}}", "");
    let shared: Value = serde_json::from_str(&cases).unwrap();
    let mut compared = 0;
    for scenario in shared["scenarios"].as_array().unwrap() {
        let events = scenario["events"].as_array().unwrap();
        for case in scenario["cases"].as_array().unwrap() {
            let query: Vec<(String, String)> = serde_json::from_value(case["query"].clone()).unwrap();
            let (status, body) = answer(events, scenario["runId"].as_str().unwrap(), &query);
            let expected = case["raw"].as_str().unwrap();
            assert!(
                status == case["status"] && body == expected,
                "{} {query:?}: {status}{}",
                scenario["name"],
                first_difference(&body, expected)
            );
            compared += 1;
        }
    }
    assert!(compared > 500, "{compared}");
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
        "\n native: …{}\n shared: …{}",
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
