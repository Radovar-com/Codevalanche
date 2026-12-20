//! Page and detail readers (`desktop/bridge/run-events-paging.mjs`): transport
//! checks matching the TypeScript page reader; no state or authority is derived.

use crate::policy::contracts::is_sha256_hex;
use crate::policy::js::{json_byte_len, parse_json, safe_integer, utf16_len};
use base64::Engine as _;
use serde_json::{Map, Value};

pub const MAX_PAGE_BYTES: usize = 256 * 1024;

/// What the bridge asked a page for.
#[derive(Clone, Debug)]
pub struct ExpectedPage<'a> {
    pub run_id: &'a str,
    pub after_seq: u64,
    pub page_size: u64,
}

/// The ref a detail read is bound to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventRef {
    pub run_id: String,
    pub seq: u64,
    pub journal_log_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Gap {
    pub reference: EventRef,
    pub bytes: u64,
}

#[derive(Clone, Debug)]
pub struct Page {
    pub response: Value,
    pub head_seq: u64,
    pub complete: bool,
    pub last_event_seq: Option<u64>,
    pub gap: Option<Gap>,
}

fn safe(value: Option<&Value>) -> Option<u64> {
    value.and_then(safe_integer).filter(|n| *n >= 0).map(|n| n as u64)
}

/// `typeof value === "string"`, 1..=512 units, no control characters.
fn id(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|v| (1..=512).contains(&utf16_len(v)) && !v.chars().any(crate::policy::js::is_control))
}

fn event_of(event: &Value, run_id: &str, seq: u64) -> bool {
    event.get("v").and_then(Value::as_f64) == Some(1.0)
        && event.get("runId").and_then(Value::as_str) == Some(run_id)
        && safe(event.get("seq")) == Some(seq)
        && event.get("seq").and_then(safe_integer).is_some()
        && event.get("kind").is_some_and(Value::is_string)
}

fn read_ref(value: Option<&Value>) -> Option<EventRef> {
    let reference = value?.as_object()?;
    if reference.keys().any(|key| !["runId", "seq", "journalLogId"].contains(&key.as_str())) {
        return None;
    }
    let run_id = id(reference.get("runId"))?.to_owned();
    let seq = safe(reference.get("seq")).filter(|seq| *seq >= 1)?;
    let journal_log_id = match reference.get("journalLogId") {
        None => None,
        Some(value) => Some(id(Some(value))?.to_owned()),
    };
    Some(EventRef { run_id, seq, journal_log_id })
}

/// `readBridgeRunEventsPage(text, expected)`.
pub fn read_bridge_run_events_page(text: &str, expected: &ExpectedPage<'_>) -> Result<Page, &'static str> {
    let response = parse_json(text.as_bytes()).ok_or("page_invalid")?;
    let page = response.get("page").and_then(Value::as_object).filter(|_| response.get("ok") == Some(&Value::Bool(true))).ok_or("page_invalid")?;
    if page.get("v").and_then(Value::as_f64) != Some(1.0) {
        return Err("page_version_unsupported");
    }
    if safe(page.get("afterSeq")) != Some(expected.after_seq) || page.get("afterSeq").and_then(safe_integer).is_none() {
        return Err("page_cursor_mismatch");
    }
    let next = safe(page.get("nextAfterSeq")).ok_or("page_invalid")?;
    let head = safe(page.get("headSeq")).ok_or("page_invalid")?;
    let complete = page.get("complete").and_then(Value::as_bool).ok_or("page_invalid")?;
    let events = page.get("events").and_then(Value::as_array).ok_or("page_too_many_events")?;
    if events.len() as u64 > expected.page_size.min(128) {
        return Err("page_too_many_events");
    }
    if json_byte_len(&Value::Object(page.clone())) > MAX_PAGE_BYTES {
        return Err("page_too_large");
    }
    for (index, event) in events.iter().enumerate() {
        if !event_of(event, expected.run_id, expected.after_seq + index as u64 + 1) {
            return Err("page_not_contiguous");
        }
    }
    let end = expected.after_seq + events.len() as u64;
    let gap = match page.get("gap") {
        None => None,
        Some(raw) => Some(read_gap(raw).ok_or("page_gap_invalid")?),
    };
    if let Some(gap) = &gap {
        if gap.reference.run_id != expected.run_id || gap.reference.seq != end + 1 {
            return Err("page_gap_misplaced");
        }
    }
    if next != gap.as_ref().map_or(end, |gap| gap.reference.seq) {
        return Err("page_next_cursor_mismatch");
    }
    if head < next {
        return Err("page_head_behind");
    }
    if complete != (next == head) {
        return Err("page_end_mismatch");
    }
    if !complete && events.is_empty() && gap.is_none() {
        return Err("page_no_progress");
    }
    let last_event_seq = events.last().and_then(|event| safe(event.get("seq")));
    Ok(Page { head_seq: head, complete, last_event_seq, gap, response })
}

fn read_gap(raw: &Value) -> Option<Gap> {
    let gap = raw.as_object()?;
    if gap.get("reason").and_then(Value::as_str) != Some("detail_required") {
        return None;
    }
    let reference = read_ref(gap.get("ref"))?;
    let bytes = safe(gap.get("bytes")).filter(|b| *b >= 1)?;
    Some(Gap { reference, bytes })
}

/// What a detail chunk is checked against.
#[derive(Clone, Debug)]
pub struct ExpectedDetail<'a> {
    pub reference: &'a EventRef,
    pub bytes: Option<u64>,
    pub offset: u64,
    pub sha256: Option<&'a str>,
    /// A read that named no journal accepts the authoritative returned one.
    pub allow_returned_journal: bool,
}

#[derive(Clone, Debug)]
pub struct DetailChunk {
    pub response: Value,
    pub bytes: Vec<u8>,
    pub next_offset: u64,
    pub total_bytes: u64,
    pub sha256: String,
    pub complete: bool,
}

/// `readBridgeRunEventDetail(text, expected)`.
pub fn read_bridge_run_event_detail(text: &str, expected: &ExpectedDetail<'_>) -> Result<DetailChunk, &'static str> {
    let response = parse_json(text.as_bytes()).ok_or("detail_invalid")?;
    let detail: &Map<String, Value> = response
        .get("detail")
        .and_then(Value::as_object)
        .filter(|detail| response.get("ok") == Some(&Value::Bool(true)) && detail.get("v").and_then(Value::as_f64) == Some(1.0))
        .ok_or("detail_invalid")?;
    let reference = read_ref(detail.get("ref")).ok_or("detail_identity_mismatch")?;
    let mut bound = expected.reference.clone();
    if expected.allow_returned_journal {
        if let Some(journal) = &reference.journal_log_id {
            bound.journal_log_id = Some(journal.clone());
        }
    }
    if reference != bound {
        return Err("detail_identity_mismatch");
    }
    let total = safe(detail.get("totalBytes")).filter(|t| *t >= 1).ok_or("detail_size_mismatch")?;
    if expected.bytes.is_some_and(|bytes| bytes != total) {
        return Err("detail_size_mismatch");
    }
    let offset = safe(detail.get("offset"));
    let next = safe(detail.get("nextOffset"));
    let (Some(offset), Some(next)) = (offset, next) else { return Err("detail_offset_mismatch") };
    if offset != expected.offset || next <= offset || next > total {
        return Err("detail_offset_mismatch");
    }
    let sha = detail.get("sha256").and_then(Value::as_str).filter(|sha| is_sha256_hex(sha)).ok_or("detail_digest_invalid")?;
    if expected.sha256.is_some_and(|known| known != sha) {
        return Err("detail_digest_invalid");
    }
    let chunk = detail
        .get("chunk")
        .and_then(Value::as_str)
        .filter(|chunk| detail.get("encoding").and_then(Value::as_str) == Some("base64") && strict_base64(chunk))
        .ok_or("detail_chunk_invalid")?;
    let complete = detail.get("complete").and_then(Value::as_bool);
    if complete != Some(next == total) {
        return Err("detail_end_mismatch");
    }
    if json_byte_len(&Value::Object(detail.clone())) > MAX_PAGE_BYTES {
        return Err("detail_chunk_too_large");
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(chunk).map_err(|_| "detail_chunk_truncated")?;
    if bytes.len() as u64 != next - offset {
        return Err("detail_chunk_truncated");
    }
    Ok(DetailChunk { bytes, next_offset: next, total_bytes: total, sha256: sha.to_owned(), complete: next == total, response })
}

/// `^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$`
fn strict_base64(chunk: &str) -> bool {
    let bytes = chunk.as_bytes();
    if bytes.len() % 4 != 0 {
        return false;
    }
    let alphabet = |b: &u8| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/';
    let Some(last) = bytes.len().checked_sub(4) else { return true };
    if !bytes[..last].iter().all(alphabet) {
        return false;
    }
    match &bytes[last..] {
        [a, b, b'=', b'='] => alphabet(a) && alphabet(b),
        [a, b, c, b'='] => alphabet(a) && alphabet(b) && alphabet(c),
        tail => tail.iter().all(alphabet),
    }
}

/// `checkedBridgePageOutcome`: a paged read is checked before it reaches the
/// phone; an invalid one becomes a 502 naming the reason.
pub fn checked_bridge_page_outcome(status: u16, text: String, page_read: Option<&crate::events::query::PageRead>, run_id: &str) -> (u16, String, Option<Page>) {
    use crate::events::query::PageRead;
    let Some(read) = page_read else { return (status, text, None) };
    if status != 200 {
        return (status, text, None);
    }
    let failure = |error: &str| (502, serde_json::json!({ "ok": false, "error": error }).to_string(), None);
    match read {
        PageRead::Unpaged => (status, text, None),
        PageRead::Page { after_seq, page_size, .. } => {
            match read_bridge_run_events_page(&text, &ExpectedPage { run_id, after_seq: *after_seq, page_size: *page_size }) {
                Ok(page) => (status, text, Some(page)),
                Err(error) => failure(error),
            }
        }
        PageRead::Detail { seq, offset, journal_log_id, .. } => {
            let reference = EventRef { run_id: run_id.to_owned(), seq: *seq, journal_log_id: journal_log_id.clone() };
            let expected = ExpectedDetail { reference: &reference, bytes: None, offset: *offset, sha256: None, allow_returned_journal: journal_log_id.is_none() };
            match read_bridge_run_event_detail(&text, &expected) {
                Ok(_) => (status, text, None),
                Err(error) => failure(error),
            }
        }
    }
}

/// The event a gap promised, once all its bytes arrived and their digest matched.
pub fn read_detail_event(bytes: &[u8], gap: &Gap) -> Result<(), &'static str> {
    let text = std::str::from_utf8(bytes).map_err(|_| "detail_not_json")?;
    let event = parse_json(text.as_bytes()).ok_or("detail_not_json")?;
    if !event_of(&event, &gap.reference.run_id, gap.reference.seq) {
        return Err("detail_event_mismatch");
    }
    if json_byte_len(&event) as u64 != gap.bytes {
        return Err("detail_not_exact");
    }
    Ok(())
}
