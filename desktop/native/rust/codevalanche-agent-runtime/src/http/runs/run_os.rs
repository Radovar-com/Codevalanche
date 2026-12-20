//! The shared Run-OS read slice for FN3 agent events. Authority remains in the
//! canonical runtime; these reducers only construct the retained observation.
use crate::{
    projection::{js_trim, text, truthy},
    AgentResult,
};
use serde_json::{json, Value};
#[path = "run_os_map.rs"]
mod mapping;
#[path = "run_os_receipts.rs"]
mod receipts;
#[derive(serde::Deserialize)]
struct RunLine {
    title: String,
    status: String,
}

// The Studio generator reads this same table. Only RunStatus selects a line.
// Its historical event labels carry neither a run status nor an outcome.
static RUN_LINES: std::sync::LazyLock<serde_json::Result<std::collections::BTreeMap<String, RunLine>>> =
    std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("../run_lines.json"))
    });

pub fn bundle(state: &Value, events: &[Value], at: &str) -> AgentResult<Value> {
    let run = state["runId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| events.first().and_then(|e| e["runId"].as_str()));
    let Some(run) = run else {
        return Ok(Value::Null);
    };
    let mut sorted: Vec<_> = events.iter().collect();
    sorted.sort_by_key(|e| e["seq"].as_u64().unwrap_or(0));
    let mut tools = Vec::<Value>::new();
    let mut approvals = vec![];
    let mut questions = Vec::<Value>::new();
    let mut errors = vec![];
    let mut parts = vec![];
    let mut dropped = vec![];
    let workspace = if state["workspace"].is_object() {
        &state["workspace"]
    } else {
        events
            .iter()
            .find(|e| e["kind"] == "run.started")
            .map(|e| &e["payload"]["workspace"])
            .unwrap_or(&Value::Null)
    };
    let workspace_id = workspace["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown-workspace");
    let conversation = workspace["conversationId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| state["goal"]["conversationId"].as_str())
        .unwrap_or(run);
    // Journal position orders the line. Only the matching snapshot decides it.
    let last = sorted.iter().rev().copied().find(|event| event["runId"] == run);
    for event in sorted {
        let Some(payload) = mapping::adapt(event) else {
            continue;
        };
        let kind = text(&payload["kind"]);
        let version = event["payloadV"].as_u64().unwrap_or(u64::MAX);
        let bad_version =
            version != 1 && !(version == 0 && ["tool.completed", "tool.output"].contains(&kind));
        let p = &event["payload"];
        let start = event["kind"] == "run.started";
        let stale = event["runId"] != run
            || start
                && ((p["workspace"]["id"]
                    .as_str()
                    .is_some_and(|s| !js_trim(s).is_empty() && js_trim(s) != workspace_id))
                    || (p["workspace"]["conversationId"]
                        .as_str()
                        .is_some_and(|s| !js_trim(s).is_empty() && js_trim(s) != conversation)));
        if bad_version || stale {
            let reason = if bad_version {
                "unsupported_payload_version"
            } else {
                "stale_context"
            };
            dropped.push(json!({"runId":event["runId"],"seq":event["seq"],"kind":kind,"reason":reason,"detail":if bad_version{format!("unsupported_payload_version:{kind}:{version}")}else{"Event does not match the active run context.".into()}}));
            continue;
        }
        if let Some(part) = mapping::part(event, &payload) {
            parts.push(part);
        }
        if kind.starts_with("tool.") {
            let old = tools
                .iter()
                .find(|t| t["toolCallId"] == payload["toolCallId"]);
            let status = match kind {
                "tool.requested" => "pending",
                "tool.started" | "tool.output" => "running",
                "tool.failed" => "failed",
                _ => "completed",
            };
            let detail = match kind {
                "tool.output" => payload
                    .get("chunk")
                    .filter(|v| truthy(v))
                    .cloned()
                    .unwrap_or(Value::Null),
                "tool.completed" => json!(payload["exitCode"]
                    .as_i64()
                    .map(|n| format!("exit {n}"))
                    .unwrap_or("completed".into())),
                "tool.failed" => json!(format!(
                    "{}: {}",
                    text(&payload["error"]["code"]),
                    text(&payload["error"]["message"])
                )),
                _ => Value::Null,
            };
            let mut tool = json!({"id":old.and_then(|o|o["id"].as_str()).map(str::to_owned).unwrap_or(format!("tool:{run}:{}",text(&payload["toolCallId"]))),"toolCallId":payload["toolCallId"],"capabilityId":payload["capabilityId"],"providerId":payload["providerId"],"status":status,"label":payload["capabilityId"],"detail":detail});
            for field in ["input", "output"] {
                let next = if (field == "input" && kind == "tool.requested")
                    || (field == "output" && kind == "tool.completed")
                {
                    payload.get(field)
                } else {
                    old.and_then(|o| o.get(field))
                };
                if let Some(value) = next {
                    tool[field] = value.clone();
                }
            }
            tool["error"] = if kind == "tool.failed" {
                payload["error"].clone()
            } else {
                old.map(|o| o["error"].clone()).unwrap_or(Value::Null)
            };
            upsert(&mut tools, "toolCallId", tool);
        } else if kind.starts_with("approval.") {
            upsert(
                &mut approvals,
                "approvalId",
                json!({"id":format!("approval:{}",text(&payload["approvalId"])),"approvalId":payload["approvalId"],"scope":payload["scope"],"status":kind.trim_start_matches("approval."),"grant":payload["grant"],"boundary":payload["boundary"],"reason":payload["reason"]}),
            );
        } else if kind == "question.requested" {
            upsert(
                &mut questions,
                "questionId",
                json!({"id":format!("question:{}",text(&payload["questionId"])),"questionId":payload["questionId"],"prompt":payload["prompt"],"questions":payload["questions"],"blocksExecution":payload["blocksExecution"],"answers":null}),
            );
        } else if kind == "question.answered" {
            for question in &mut questions {
                if question["questionId"] == payload["questionId"] {
                    question["answers"] = payload["answers"].clone();
                }
            }
        } else if kind == "error.raised" {
            errors.push(json!({"id":format!("error:{run}:{}",event["seq"]),"source":payload["source"],"code":payload["error"]["code"],"message":payload["error"]["message"],"recoverable":payload["recoverable"]}));
        }
    }
    let mut projection = json!({"messages":[],"tools":tools,"approvals":approvals,
        "questions":questions,"droppedEvents":dropped});
    if let Some(status) = crate::kernel::RunStatus::read(state) {
        use crate::kernel::RunStatus::*;
        let outcome = if status == Interrupted { Some("interrupted") } else { status.terminal_outcome() };
        projection["lifecycle"] = json!({"status":status,"outcome":outcome,"finishedAt":state["finishedAt"]});
        let lines = RUN_LINES.as_ref().map_err(|_| {
            crate::AgentError::new(500, "run_lines_invalid", "run_lines_invalid")
        })?;
        if let Some(line) = lines.get(status.wire()) {
            let time = state["finishedAt"].as_str().or_else(|| last.and_then(|e| e["ts"].as_str()));
            parts.push(json!({"id":format!("part:{run}:run-state"),"runId":run,
                "seq":last.and_then(|e|e["seq"].as_u64()).unwrap_or_default(),
                "kind":"text","eventKind":"run.state","title":line.title,"body":state["failedReason"],
                "status":line.status,"relatedId":run,"changedPaths":[],
                "createdAt":time.unwrap_or("1970-01-01T00:00:00.000Z"),"metadata":{"engineStatus":status}}));
        }
        if status == Failed {
            let reason = state["failedReason"].as_str().filter(|s| !s.is_empty());
            errors.push(json!({"id":format!("error:{run}:run"),"source":"run","recoverable":false,
                "code":reason.unwrap_or("run_failed"),"message":reason.unwrap_or("Run failed.")}));
        }
    }
    projection["errors"] = Value::Array(errors);
    projection["messageParts"] = Value::Array(parts);
    Ok(json!({"projection":projection,"receipts":receipts::build(state,events,run,workspace_id,conversation,at)?}))
}
fn upsert(list: &mut Vec<Value>, key: &str, value: Value) {
    if let Some(old) = list.iter_mut().find(|e| e[key] == value[key]) {
        *old = value;
    } else {
        list.push(value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn run_os_uses_the_engine_even_with_contradictory_events() {
        let events = [json!({"runId":"r","seq":7,"payloadV":1,"kind":"run.failed","payload":{"reason":"late"}})];
        let view = |status: &str| {
            let state = json!({"runId":"r","status":status,"failedReason":null,"finishedAt":null});
            bundle(&state, &events, "2026-12-11T22:00:00.000Z").unwrap()["projection"].clone()
        };
        let live = view("cancel_requested");
        assert_eq!(live["errors"], json!([]));
        assert_eq!(live["lifecycle"]["status"], "cancel_requested");
        assert_eq!(live["messageParts"][0]["eventKind"], "run.state");
        assert_eq!(live["messageParts"][0]["seq"], 7);
        assert_eq!(view("cancelled")["lifecycle"]["outcome"], "stopped");
        assert_eq!(view("interrupted")["lifecycle"]["outcome"], "interrupted");
        assert_eq!(view("failed")["errors"][0]["code"], "run_failed");
        assert_eq!(view("running")["messageParts"], json!([]));
    }
}
