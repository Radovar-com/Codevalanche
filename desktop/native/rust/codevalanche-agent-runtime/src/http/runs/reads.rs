//! Bounded public event observations. Byte budgets are measured after redaction.
use crate::{kernel, AgentResult};
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[path = "public.rs"]
mod public;
pub use public::{public_json, public_value};
pub(super) mod contract;
pub(super) mod detail_contract;
const READ_ATTEMPT_MS: u32 = 35_000;
const DETAIL_IDENTITY_MISMATCH: &str = "detail_identity_mismatch";
const DETAIL_IDENTITY_TOO_LONG: &str = "detail_identity_too_long";
const DETAIL_MISSING_EVENT: &str = "event_not_found";
const DETAIL_INVALID_LOG: &str = "invalid_codevalanche_agent_event_log";
const DETAIL_MISSING_RUN: &str = "run_not_found";
const DETAIL_ENCODING: &str = "base64";
pub(super) const MAX_PAGE_SIZE: usize = 128;
pub(super) const READ_SUCCESS: u16 = 200;
pub(super) const PAGE_VERSION: u8 = 1;
pub(super) const BAD_CURSOR: &str = "after_seq_invalid";
pub(super) const BAD_SIZE: &str = "page_size_invalid";
const AFTER_HEAD: &str = "after_seq_beyond_head";
const MAX_BYTES: usize = 256 * 1024;
pub(super) const LARGEST: u64 = 9_007_199_254_740_991;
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
mod events;
mod events_control;
#[cfg(test)]
mod events_tests;
pub use events_control::control;

// Reserve the worst case, including a possible gap, before any real member
// is written. This estimate must not enter the writer mutation trace.
fn page_budget(run: &str, after: u64, head: u64, journal: Option<&str>) -> usize {
    let envelope = json!({
        "v":PAGE_VERSION,"afterSeq":after,"nextAfterSeq":LARGEST,"headSeq":head,
        "complete":false,"events":[],"gap":{
            "reason":events::DETAIL_REQUIRED,"ref":event_ref(run,LARGEST,journal),"bytes":LARGEST
        }
    });
    MAX_BYTES.saturating_sub(encoded(&envelope).len())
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
    if !(1..=MAX_PAGE_SIZE).contains(&size) {
        return Ok(events::refuse(BAD_SIZE));
    }
    if after > LARGEST {
        return Ok(events::refuse(BAD_CURSOR));
    }
    if after > head {
        return Ok(events::refuse(AFTER_HEAD));
    }
    let j = journal(first.map(std::slice::from_ref).unwrap_or(&[]));
    let budget = page_budget(run, after, head, j);
    let mut used = 0;
    let mut selected = vec![];
    let mut gap = None;
    let mut next = after;
    for event in events
        .iter()
        .filter(|e| e["seq"].as_u64().is_some_and(|s| s > after))
        .take(size)
    {
        let observed = public_value(event);
        let bytes = encoded(&observed).len();
        let cost = bytes + usize::from(!selected.is_empty());
        if used + cost <= budget {
            next = observed["seq"].as_u64().unwrap_or(after);
            selected.push(observed);
            used += cost;
            continue;
        }
        if bytes > budget {
            let seq = event["seq"].as_u64().unwrap_or(0);
            gap = Some(events::Gap::new(run, seq, j, bytes));
            next = seq;
        }
        break;
    }
    Ok(events::ready(after, next, head, selected, gap))
}
pub fn detail(
    request: &str,
    run: &str,
    events: &[Value],
    seq: u64,
    offset: u64,
    expected_journal: Option<&str>,
) -> AgentResult<Value> {
    let refuse = |status, error| detail_contract::refuse(request, run, status, error);
    if events.is_empty() {
        return Ok(refuse(404, DETAIL_MISSING_RUN));
    }
    if kernel::validate_log(events)["ok"] != true {
        return Ok(refuse(409, DETAIL_INVALID_LOG));
    }
    let Some(event) = events.iter().find(|e| e["seq"] == seq) else {
        return Ok(refuse(404, DETAIL_MISSING_EVENT));
    };
    let j = journal(events);
    if j != expected_journal {
        return Ok(refuse(409, DETAIL_IDENTITY_MISMATCH));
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
    detail_encoded_as(request, run, bytes, seq, offset, journal)
}

fn detail_encoded_as<R: detail_contract::Output>(
    request: &str,
    run: &str,
    bytes: &[u8],
    seq: u64,
    offset: u64,
    journal: Option<&str>,
) -> AgentResult<R> {
    let refuse = |error| detail_contract::refuse(request, run, 400, error);
    if offset >= bytes.len() as u64 {
        return Ok(refuse(super::query::BAD_DETAIL_OFFSET));
    }
    let hash = format!("{:x}", Sha256::digest(bytes));
    let reference = event_ref(run, seq, journal);
    let envelope = json!({"requestId":request,"ok":true,"runId":run,"detail":{"v":PAGE_VERSION,"ref":reference,"offset":LARGEST,"nextOffset":LARGEST,"totalBytes":LARGEST,"complete":false,"sha256":hash,"encoding":DETAIL_ENCODING,"chunk":""}});
    let room = MAX_BYTES.saturating_sub(encoded(&envelope).len()) / 4 * 3;
    if room < 1 {
        return Ok(refuse(DETAIL_IDENTITY_TOO_LONG));
    }
    let start = offset as usize;
    let next = bytes.len().min(start + room);
    let chunk = base64::engine::general_purpose::STANDARD.encode(&bytes[start..next]);
    Ok(detail_contract::success(request, run, detail_contract::Chunk {
        version: detail_contract::Version,
        reference: detail_contract::Reference::new(run, seq, journal),
        offset,
        next,
        total: bytes.len(),
        complete: next == bytes.len(),
        hash: &hash,
        encoding: detail_contract::Encoding,
        chunk: &chunk,
    }))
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
    let refuse = |error| encoded(&events::refuse(error));
    if !(1..=MAX_PAGE_SIZE).contains(&size) {
        return Ok(refuse(BAD_SIZE));
    }
    if after > LARGEST {
        return Ok(refuse(BAD_CURSOR));
    }
    if after > head {
        return Ok(refuse(AFTER_HEAD));
    }
    let first_value = first.map(|e| e.value.clone());
    let journal = journal(
        first_value
            .as_ref()
            .map(std::slice::from_ref)
            .unwrap_or(&[]),
    );
    let budget = page_budget(run, after, head, journal);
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
            gap = Some(events::Gap::new(run, next, journal, bytes));
        }
        break;
    }
    Ok(events::wire(after, next, head, &selected, gap))
}

pub fn detail_wire(
    request: &str,
    run: &str,
    events: &[kernel::WireEvent],
    seq: u64,
    offset: u64,
    expected_journal: Option<&str>,
) -> AgentResult<Value> {
    detail_wire_as(request, run, events, seq, offset, expected_journal)
}

pub(super) fn detail_wire_as<R: detail_contract::Output>(
    request: &str,
    run: &str,
    events: &[kernel::WireEvent],
    seq: u64,
    offset: u64,
    expected_journal: Option<&str>,
) -> AgentResult<R> {
    let refuse = |status, error| detail_contract::refuse(request, run, status, error);
    if events.is_empty() {
        return Ok(refuse(404, DETAIL_MISSING_RUN));
    }
    let values: Vec<_> = events.iter().map(|e| e.value.clone()).collect();
    if kernel::validate_log(&values)["ok"] != true {
        return Ok(refuse(409, DETAIL_INVALID_LOG));
    }
    let Some(event) = events.iter().find(|e| e.value["seq"] == seq) else {
        return Ok(refuse(404, DETAIL_MISSING_EVENT));
    };
    let journal = journal(&values);
    if journal != expected_journal {
        return Ok(refuse(409, DETAIL_IDENTITY_MISMATCH));
    }
    let raw = public_json(&event.json_stringify())?;
    detail_encoded_as(request, run, raw.as_bytes(), seq, offset, journal)
}
