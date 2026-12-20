//! Ordered durable delivery planning, with an explicit replay barrier at lag.
use crate::{AgentError, AgentResult};
use chrono::{DateTime, SecondsFormat, TimeZone, Utc};
use serde_json::{json, Value};

pub const HIGH_WATER_MARK: usize = 64;
pub const LOG_ID: &str = "codevalanche_agent_event_log_v1";
pub const HEARTBEAT_INTERVAL_MS: f64 = 10_000.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
fn trim(value: &str) -> &str {
    value.trim_matches(|character: char| {
        character == '\u{feff}' || (character.is_whitespace() && character != '\u{85}')
    })
}

fn refusal(reason: &str) -> AgentError {
    AgentError::new(400, "agent_stream_projection_invalid", reason)
}
fn sequence(value: &Value, zero: bool, field: &str) -> AgentResult<u64> {
    value
        .as_f64()
        .filter(|n| {
            n.is_finite()
                && n.fract() == 0.0
                && *n >= if zero { 0.0 } else { 1.0 }
                && *n <= MAX_SAFE_INTEGER
        })
        .map(|n| n as u64)
        .ok_or_else(|| {
            refusal(&format!(
                "codevalanche_agent_protocol_projection_invalid_{field}:{}",
                codevalanche_projects::fs::json_stringify(value, false)
            ))
        })
}
fn identity<'a>(value: &'a Value, field: &str) -> AgentResult<&'a str> {
    value
        .as_str()
        .filter(|value| !trim(value).is_empty())
        .ok_or_else(|| {
            refusal(&format!(
                "codevalanche_agent_protocol_projection_invalid_{field}"
            ))
        })
}
fn delivery_class(kind: &Value) -> AgentResult<&'static str> {
    match kind.as_str().unwrap_or("") {
        "tool.stdout" | "tool.stderr" => Ok("best_effort"),
        "run.started"
        | "run.checkpointed"
        | "run.cancel.requested"
        | "run.recovery.decision"
        | "run.finished"
        | "run.failed"
        | "run.cancelled"
        | "plan.proposed"
        | "tool.requested"
        | "tool.started"
        | "tool.provider_entered"
        | "tool.exited"
        | "tool.resolved"
        | "tool.failed"
        | "user_question.requested"
        | "user_question.answered"
        | "user_question.resume_started"
        | "user_question.cancelled"
        | "user_question.timed_out"
        | "approval.requested"
        | "approval.granted"
        | "approval.rejected"
        | "approval.batched"
        | "evidence.added"
        | "budget.updated"
        | "claim.waived"
        | "lease.takeover"
        | "authority.denied"
        | "external_diff.decision_requested"
        | "external_diff.decided" => Ok("required"),
        _ => Err(refusal(&format!(
            "unknown_codevalanche_agent_event_kind:{}",
            kind.as_str().unwrap_or("undefined")
        ))),
    }
}
pub fn initial(after_seq: u64) -> AgentResult<Value> {
    sequence(&json!(after_seq), true, "after_seq")?;
    Ok(
        json!({"lastObservedSeq":after_seq,"replayRequired":false,"replayFromSeq":null,"replayThroughSeq":0}),
    )
}
/// Native indexed reads may carry only the bounded delivery prefix plus a verified head.
pub fn plan_window(input: &Value, pending_count: usize, head_sequence: u64) -> AgentResult<Value> {
    let mut empty = input.clone();
    empty["events"] = json!([]);
    let mut result = plan(&empty)?;
    let slots =
        sequence(&input["availableSlots"], true, "capacity")?.min(HIGH_WATER_MARK as u64) as usize;
    if slots == 0 || pending_count == 0 {
        return Ok(result);
    }
    let after = sequence(
        &input["state"]["lastObservedSeq"],
        true,
        "last_observed_seq",
    )?;
    sequence(&json!(head_sequence), false, "event_seq")?;
    if after.checked_add(pending_count as u64) != Some(head_sequence) {
        return Err(refusal(
            "codevalanche_agent_protocol_projection_window_range_invalid",
        ));
    }
    let run_id = identity(&input["runId"], "run_id")?;
    let log_id = identity(&input["logId"], "log_id")?;
    let headers = input["events"]
        .as_array()
        .ok_or_else(|| refusal("Invalid event batch."))?;
    let required = if input["state"]["replayRequired"] == true {
        pending_count.min(1)
    } else {
        pending_count.min(slots)
    };
    if headers.len() > pending_count || headers.len() < required {
        return Err(refusal(
            "codevalanche_agent_protocol_projection_window_incomplete",
        ));
    }
    for (index, event) in headers.iter().enumerate() {
        if event["runId"] != run_id
            || sequence(&event["seq"], false, "event_seq")? != after + index as u64 + 1
        {
            return Err(refusal(
                "codevalanche_agent_protocol_projection_window_sequence_invalid",
            ));
        }
    }
    if input["state"]["replayRequired"] == true {
        result["state"]["lastObservedSeq"] = json!(head_sequence);
        result["state"]["replayThroughSeq"] = json!(head_sequence);
        return Ok(result);
    }
    if pending_count <= slots {
        return plan(input);
    }
    let direct = slots.saturating_sub(1);
    let mut prefix = input.clone();
    prefix["events"] = json!(&headers[..direct]);
    result = plan(&prefix)?;
    let from = after + direct as u64 + 1;
    result["state"]["lastObservedSeq"] = json!(head_sequence);
    result["state"]["replayRequired"] = json!(true);
    result["state"]["replayFromSeq"] = json!(from);
    result["state"]["replayThroughSeq"] = json!(head_sequence);
    result["deliveries"].as_array_mut().unwrap().push(json!({"type":"lagged","lagged":{"runId":run_id,"logId":log_id,"fromSeq":from,"toSeq":head_sequence,"count":head_sequence-from+1,"recovery":"durable_replay_required"}}));
    Ok(result)
}
pub fn plan(input: &Value) -> AgentResult<Value> {
    let mut state = input["state"].clone();
    let last = sequence(&state["lastObservedSeq"], true, "last_observed_seq")?;
    let through = sequence(&state["replayThroughSeq"], true, "replay_through_seq")?;
    let replay = state["replayRequired"]
        .as_bool()
        .ok_or_else(|| refusal("codevalanche_agent_protocol_projection_invalid_replay_required"))?;
    if replay {
        let from = sequence(&state["replayFromSeq"], false, "replay_from_seq")?;
        if from > through || through > last {
            return Err(refusal(
                "codevalanche_agent_protocol_projection_invalid_replay_range",
            ));
        }
    } else if state.get("replayFromSeq") != Some(&Value::Null) || through != 0 {
        return Err(refusal(
            "codevalanche_agent_protocol_projection_unexpected_replay_range",
        ));
    }
    let run_id = identity(&input["runId"], "run_id")?;
    let log_id = identity(&input["logId"], "log_id")?;
    let slots = sequence(&input["availableSlots"], true, "capacity")?;
    let events = input["events"]
        .as_array()
        .ok_or_else(|| refusal("Invalid event batch."))?;
    if slots == 0 || events.is_empty() {
        return Ok(json!({"state":state,"deliveries":[]}));
    }
    let mut expected = last + 1;
    for event in events {
        if event["runId"] != run_id {
            return Err(refusal(&format!(
                "codevalanche_agent_protocol_projection_run_mismatch:{run_id}:{}",
                event["runId"].as_str().unwrap_or("undefined")
            )));
        }
        let actual = sequence(&event["seq"], false, "event_seq")?;
        if actual != expected {
            return Err(refusal(&format!(
                "codevalanche_agent_protocol_projection_sequence_gap:{expected}:{actual}"
            )));
        }
        expected += 1;
    }
    let observed = expected - 1;
    state["lastObservedSeq"] = json!(observed);
    if replay {
        state["replayThroughSeq"] = json!(observed);
        return Ok(json!({"state":state,"deliveries":[]}));
    }
    let slots = slots.min(HIGH_WATER_MARK as u64) as usize;
    let direct = if events.len() <= slots {
        events.len()
    } else {
        slots.saturating_sub(1)
    };
    let mut deliveries = Vec::with_capacity(slots.min(events.len()));
    for event in events.iter().take(direct) {
        deliveries.push(
            json!({"type":"event","event":event,"deliveryClass":delivery_class(&event["kind"])?}),
        );
    }
    if direct < events.len() {
        let from = sequence(&events[direct]["seq"], false, "event_seq")?;
        state["replayRequired"] = json!(true);
        state["replayFromSeq"] = json!(from);
        state["replayThroughSeq"] = json!(observed);
        deliveries.push(json!({"type":"lagged","lagged":{"runId":run_id,"logId":log_id,"fromSeq":from,"toSeq":observed,"count":observed-from+1,"recovery":"durable_replay_required"}}));
    }
    Ok(json!({"state":state,"deliveries":deliveries}))
}

pub fn heartbeat(input: &Value) -> AgentResult<Value> {
    let now = input["nowMs"]
        .as_i64()
        .ok_or_else(|| refusal("Invalid heartbeat clock."))?;
    let events = input["events"]
        .as_array()
        .ok_or_else(|| refusal("Invalid heartbeat events."))?;
    let started = events
        .iter()
        .filter(|event| event["kind"] == "run.started")
        .filter_map(|event| event["ts"].as_str())
        .map(trim)
        .find_map(|text| {
            DateTime::parse_from_rfc3339(text)
                .ok()
                .map(|date| (text, date.timestamp_millis()))
        });
    let head = events
        .iter()
        .filter_map(|event| event["seq"].as_f64())
        .filter(|seq| seq.is_finite())
        .fold(0.0, f64::max);
    let ts = Utc
        .timestamp_millis_opt(now)
        .single()
        .ok_or_else(|| refusal("Invalid heartbeat clock."))?
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let head = if head.fract() == 0.0 && head <= (MAX_SAFE_INTEGER) {
        json!(head as u64)
    } else {
        serde_json::Number::from_f64(head).map_or(Value::Null, Value::Number)
    };
    Ok(
        json!({"runId":input["runId"],"ts":ts,"startedAt":started.map(|(text,_)|text),"elapsedMs":started.map(|(_,ms)|(now-ms).max(0)),"headSeq":head}),
    )
}
pub fn heartbeat_due(input: &Value) -> bool {
    let Some(now) = input["nowMs"].as_f64().filter(|n| n.is_finite()) else {
        return false;
    };
    let Some(last) = input["lastFrameAtMs"].as_f64().filter(|n| n.is_finite()) else {
        return false;
    };
    now - last
        >= input
            .get("intervalMs")
            .and_then(Value::as_f64)
            .unwrap_or(HEARTBEAT_INTERVAL_MS)
}
/// `data` is already wire encoded, including any exact legacy UTF-16 strings.
pub fn frame(event: &'static str, data: &str) -> Vec<u8> {
    format!("event: {event}\ndata: {data}\n\n").into_bytes()
}
