//! Bounded public event observations. Byte budgets are measured after redaction.
use crate::{
    kernel::{self, RunStatus},
    projection::{array, text},
    AgentResult,
};
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[path = "public.rs"]
mod public;
pub use public::{public_json, public_value};
const MAX_BYTES: usize = 256 * 1024;
const LARGEST: u64 = 9_007_199_254_740_991;
fn encoded(value: &Value) -> String {
    codevalanche_projects::fs::json_stringify(value, false)
}
fn journal(events: &[Value]) -> Option<&str> {
    let first = events.first()?;
    if first["kind"] != "run.started" {
        return None;
    }
    first["payload"]["nativeRunBinding"]["journalLogId"]
        .as_str()
        .filter(|s| super::query::read_id(s) && public_value(&json!(s)) == *s)
}
fn event_ref(run: &str, seq: u64, journal: Option<&str>) -> Value {
    let mut value = json!({});
    if let Some(j) = journal {
        value["journalLogId"] = json!(j);
    }
    value["runId"] = json!(run);
    value["seq"] = json!(seq);
    value
}
pub fn control(state: &Value, count: usize, last: u64) -> Value {
    let question = &state["pendingUserQuestion"];
    let recovery = &state["recovery"];
    let terminal = RunStatus::read(state).is_some_and(RunStatus::is_terminal);
    json!({"v":1,"runId":state["runId"],"status":state["status"],"revision":{"eventCount":count,"lastSeq":last},"attempt":{"retryOfRunId":state["retryOfRunId"],"toolCalls":array(&state["toolCalls"]).len(),"unsettledToolCallIds":array(&state["toolCalls"]).iter().filter(|t|matches!(text(&t["status"]),"requested"|"running"|"needs_verification")).map(|t|t["toolCallId"].clone()).collect::<Vec<_>>()},"pending":{"approvalIds":state["pendingApprovalIds"],"userQuestion":if question.is_null(){Value::Null}else{json!({"requestId":question["requestId"],"toolCallId":question["toolCallId"],"status":question["status"]})},"externalDiffApprovalIds":array(&state["externalDiffDecisions"]).iter().filter(|d|d["status"]=="requested").map(|d|d["approvalId"].clone()).collect::<Vec<_>>(),"recovery":if recovery.is_null(){Value::Null}else{json!({"uncertainToolCallId":recovery["uncertainToolCallId"],"lastDecision":recovery["lastDecision"],"handoffRunId":recovery["handoffRunId"]})}},"cancelRequested":state["cancelRequested"],"terminal":terminal,"finishedAt":state["finishedAt"],"failedReason":state["failedReason"],"degradedEvents":array(&state["degradedEvents"]).len()})
}
pub fn page(run: &str, events: &[Value], after: u64, size: usize) -> AgentResult<Value> {
    page_window(
        run,
        events,
        events.last().and_then(|e| e["seq"].as_u64()).unwrap_or(0),
        events.first(),
        after,
        size,
    )
}
pub fn page_window(
    run: &str,
    events: &[Value],
    head: u64,
    first: Option<&Value>,
    after: u64,
    size: usize,
) -> AgentResult<Value> {
    if !(1..=128).contains(&size) {
        return Ok(json!({"ok":false,"error":"page_size_invalid"}));
    }
    if after > LARGEST {
        return Ok(json!({"ok":false,"error":"after_seq_invalid"}));
    }
    if after > head {
        return Ok(json!({"ok":false,"error":"after_seq_beyond_head"}));
    }
    let j = journal(first.map(std::slice::from_ref).unwrap_or(&[]));
    let envelope = json!({"v":1,"afterSeq":after,"nextAfterSeq":LARGEST,"headSeq":head,"complete":false,"events":[],"gap":{"reason":"detail_required","ref":event_ref(run,LARGEST,j),"bytes":LARGEST}});
    let budget = MAX_BYTES.saturating_sub(encoded(&envelope).len());
    let mut used = 0;
    let mut selected = vec![];
    let mut gap = None;
    for event in events
        .iter()
        .filter(|e| e["seq"].as_u64().is_some_and(|s| s > after))
        .take(size)
    {
        let observed = public_value(event);
        let bytes = encoded(&observed).len();
        let cost = bytes + usize::from(!selected.is_empty());
        if used + cost <= budget {
            selected.push(observed);
            used += cost;
            continue;
        }
        if bytes > budget {
            gap = Some(
                json!({"reason":"detail_required","ref":event_ref(run,event["seq"].as_u64().unwrap_or(0),j),"bytes":bytes}),
            );
        }
        break;
    }
    let next = gap
        .as_ref()
        .and_then(|g| g["ref"]["seq"].as_u64())
        .or_else(|| selected.last().and_then(|e| e["seq"].as_u64()))
        .unwrap_or(after);
    let mut value = json!({"v":1,"afterSeq":after,"nextAfterSeq":next,"headSeq":head,"complete":next==head,"events":selected});
    if let Some(g) = gap {
        value["gap"] = g;
    }
    Ok(json!({"ok":true,"page":value}))
}
pub fn detail(
    request: &str,
    run: &str,
    events: &[Value],
    seq: u64,
    offset: u64,
    expected_journal: Option<&str>,
) -> AgentResult<Value> {
    let refuse = |status, error| json!({"status":status,"body":{"requestId":request,"ok":false,"runId":run,"error":error}});
    if events.is_empty() {
        return Ok(refuse(404, "run_not_found"));
    }
    if kernel::validate_log(events)["ok"] != true {
        return Ok(refuse(409, "invalid_codevalanche_agent_event_log"));
    }
    let Some(event) = events.iter().find(|e| e["seq"] == seq) else {
        return Ok(refuse(404, "event_not_found"));
    };
    let j = journal(events);
    if j != expected_journal {
        return Ok(refuse(409, "detail_identity_mismatch"));
    }
    detail_bytes(request, run, event, seq, offset, j)
}
pub fn detail_bytes(
    request: &str,
    run: &str,
    event: &Value,
    seq: u64,
    offset: u64,
    journal: Option<&str>,
) -> AgentResult<Value> {
    let bytes = encoded(&public_value(event)).into_bytes();
    detail_encoded(request, run, &bytes, seq, offset, journal)
}
pub fn detail_encoded(
    request: &str,
    run: &str,
    bytes: &[u8],
    seq: u64,
    offset: u64,
    journal: Option<&str>,
) -> AgentResult<Value> {
    let refuse = |error| json!({"status":400,"body":{"requestId":request,"ok":false,"runId":run,"error":error}});
    if offset >= bytes.len() as u64 {
        return Ok(refuse("detail_offset_invalid"));
    }
    let hash = format!("{:x}", Sha256::digest(bytes));
    let reference = event_ref(run, seq, journal);
    let envelope = json!({"requestId":request,"ok":true,"runId":run,"detail":{"v":1,"ref":reference,"offset":LARGEST,"nextOffset":LARGEST,"totalBytes":LARGEST,"complete":false,"sha256":hash,"encoding":"base64","chunk":""}});
    let room = MAX_BYTES.saturating_sub(encoded(&envelope).len()) / 4 * 3;
    if room < 1 {
        return Ok(refuse("detail_identity_too_long"));
    }
    let start = offset as usize;
    let next = bytes.len().min(start + room);
    Ok(
        json!({"status":200,"body":{"requestId":request,"ok":true,"runId":run,"detail":{"v":1,"ref":reference,"offset":offset,"nextOffset":next,"totalBytes":bytes.len(),"complete":next==bytes.len(),"sha256":hash,"encoding":"base64","chunk":base64::engine::general_purpose::STANDARD.encode(&bytes[start..next])}}}),
    )
}

/// The indexed window is measured and emitted through its exact wire codec;
/// an opaque legacy string is never measured as its private intern handle.
pub fn page_wire(
    run: &str,
    events: &[kernel::WireEvent],
    head: u64,
    first: Option<&kernel::WireEvent>,
    after: u64,
    size: usize,
) -> AgentResult<String> {
    let refuse = |error| encoded(&json!({"ok":false,"error":error}));
    if !(1..=128).contains(&size) {
        return Ok(refuse("page_size_invalid"));
    }
    if after > LARGEST {
        return Ok(refuse("after_seq_invalid"));
    }
    if after > head {
        return Ok(refuse("after_seq_beyond_head"));
    }
    let first_value = first.map(|e| e.value.clone());
    let journal = journal(
        first_value
            .as_ref()
            .map(std::slice::from_ref)
            .unwrap_or(&[]),
    );
    let envelope = json!({"v":1,"afterSeq":after,"nextAfterSeq":LARGEST,"headSeq":head,"complete":false,"events":[],"gap":{"reason":"detail_required","ref":event_ref(run,LARGEST,journal),"bytes":LARGEST}});
    let budget = MAX_BYTES.saturating_sub(encoded(&envelope).len());
    let mut used = 0;
    let mut selected = Vec::new();
    let mut gap = None;
    let mut next = after;
    for event in events
        .iter()
        .filter(|e| e.value["seq"].as_u64().is_some_and(|s| s > after))
        .take(size)
    {
        let raw = public_json(&event.json_stringify())?;
        let bytes = raw.len();
        let cost = bytes + usize::from(!selected.is_empty());
        if used + cost <= budget {
            next = event.value["seq"].as_u64().unwrap_or(next);
            selected.push(raw);
            used += cost;
            continue;
        }
        if bytes > budget {
            next = event.value["seq"].as_u64().unwrap_or(next);
            gap = Some(
                json!({"reason":"detail_required","ref":event_ref(run,next,journal),"bytes":bytes}),
            );
        }
        break;
    }
    let mut page = json!({"v":1,"afterSeq":after,"nextAfterSeq":next,"headSeq":head,"complete":next==head,"events":[]});
    if let Some(gap) = gap {
        page["gap"] = gap;
    }
    Ok(encoded(&json!({"ok":true,"page":page})).replacen(
        "\"events\":[]",
        &format!("\"events\":[{}]", selected.join(",")),
        1,
    ))
}

pub fn detail_wire(
    request: &str,
    run: &str,
    events: &[kernel::WireEvent],
    seq: u64,
    offset: u64,
    expected_journal: Option<&str>,
) -> AgentResult<Value> {
    let refuse = |status, error| json!({"status":status,"body":{"requestId":request,"ok":false,"runId":run,"error":error}});
    if events.is_empty() {
        return Ok(refuse(404, "run_not_found"));
    }
    let values: Vec<_> = events.iter().map(|e| e.value.clone()).collect();
    if kernel::validate_log(&values)["ok"] != true {
        return Ok(refuse(409, "invalid_codevalanche_agent_event_log"));
    }
    let Some(event) = events.iter().find(|e| e.value["seq"] == seq) else {
        return Ok(refuse(404, "event_not_found"));
    };
    let journal = journal(&values);
    if journal != expected_journal {
        return Ok(refuse(409, "detail_identity_mismatch"));
    }
    let raw = public_json(&event.json_stringify())?;
    detail_encoded(request, run, raw.as_bytes(), seq, offset, journal)
}
