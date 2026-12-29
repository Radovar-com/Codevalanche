//! Replays tests/fixtures/fn3-agent-runtime/preview-tools-node.json: which preview calls an agent
//! may make, which folder is previewed, and how the answer is marked as untrusted.
use super::*;
#[path = "../../../../tests/support/frozen.rs"]
mod frozen;
use frozen::Frozen;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../tests/fixtures/fn3-agent-runtime/preview-tools-node.json")).unwrap()
}
fn rows(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}
fn answer<T: Into<Value>, E: Into<Value>>(result: Result<T, E>) -> Value {
    match result {
        Ok(value) => json!({ "value": value.into() }),
        Err(error) => json!({ "error": error.into() }),
    }
}

#[test]
fn every_frozen_answer_is_marked_untrusted_the_same() {
    let fixture = fixture();
    let mut out = Frozen::default();
    out.row("source", &fixture["source"], &json!(UNTRUSTED_DATA_SOURCE));
    out.row("sandboxRequired", &fixture["sandboxRequired"], &json!(SANDBOX_REQUIRED));
    let id = "0123456789abcdef";
    for (index, case) in rows(&fixture["envelopes"]).iter().enumerate() {
        let native = wrap_untrusted_data(case["source"].as_str().unwrap(), case["content"].as_str().unwrap(), Some(case["id"].as_str().unwrap_or(id)));
        let frozen = case.get("value").map_or_else(|| json!({ "error": case["error"] }), |value| json!({ "value": value }));
        out.row(&format!("envelope {index}"), &frozen, &answer(native));
    }
    for (index, case) in rows(&fixture["projections"]).iter().enumerate() {
        out.text(&format!("codex {index}"), &case["codex"].to_string(), &codex_with_id(&case["result"], id).to_string());
        out.text(&format!("mcp {index}"), &case["mcp"].to_string(), &mcp_with_id(&case["result"], id).to_string());
    }
    out.same();
}

#[test]
fn every_frozen_preview_call_is_forwarded_or_refused_the_same() {
    let mut out = Frozen::default();
    for (index, case) in rows(&fixture()["executions"]).iter().enumerate() {
        let (tool, aborted) = (case["tool"].as_str().unwrap(), case["aborted"] == true);
        let native = check(
            tool,
            case["arguments"].as_object().unwrap(),
            case["runId"].as_str().unwrap_or("run-1"),
            Path::new(case["workspaceRoot"].as_str().unwrap_or("/w")),
            &move || aborted,
        );
        out.row(&format!("{index} {tool}"), &case["error"], &native.err().map_or(Value::Null, Value::from));
    }
    out.same();
}

#[test]
fn every_frozen_preview_input_is_read_the_same() {
    let mut out = Frozen::default();
    for case in rows(&fixture()["schemas"]) {
        for action in ["start", "stop"] {
            let mut input = case["input"].as_object().unwrap().clone();
            input.insert("action".into(), json!(action));
            let native = parse_run(&input).map(|read| {
                assert_eq!(read.port, None);
                json!({ "action": read.action, "includeLog": read.include_log, "logLineLimit": read.log_line_limit,
                    "waitForReady": read.wait_for_ready, "maxWaitMs": read.max_wait_ms, "pollIntervalMs": read.poll_interval_ms })
            });
            out.row(&format!("{action} {}", case["input"]), &case[action], &answer(native));
        }
        let native = parse_get(case["input"].as_object().unwrap()).map(|(log, lines)| json!({ "includeLog": log, "logLineLimit": lines }));
        out.row(&format!("status {}", case["input"]), &case["status"], &answer(native));
    }
    out.same();
}

#[test]
fn every_frozen_folder_previews_the_same_project() {
    let mut out = Frozen::default();
    for case in rows(&fixture()["resolution"]) {
        let temp = tempfile::tempdir().unwrap();
        for (path, text) in case["files"].as_object().unwrap() {
            let file = temp.path().join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, text.as_str().unwrap()).unwrap();
        }
        let project = match locate_project(temp.path()) {
            Ok((nested, mode)) => {
                let relative = nested.map_or(".".to_owned(), |(root, relative)| {
                    assert_eq!(root, fs::canonicalize(temp.path().join(&relative)).unwrap());
                    relative
                });
                json!({ "executionMode": mode, "relativeRoot": relative, "rootDir": relative })
            }
            Err(error) => json!({ "error": error }),
        };
        let native = json!({ "staticReady": static_preview_ready(temp.path()).unwrap(), "project": project });
        out.row(case["name"].as_str().unwrap(), &json!({ "staticReady": case["staticReady"], "project": case["project"] }), &native);
    }
    out.same_except(&[(
        "nestedDeep",
        "a folder whose package.json starts nothing is only a container: nested_projects now looks inside it, Node stopped there",
    )]);
}
