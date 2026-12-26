//! Delivery of run events to the phone: long poll, the paged SSE stream with
//! detail gaps, and the legacy SSE stream with agent C's resume, heartbeat and
//! outbound budget (`run-events-delivery.mjs`, `handleStream` in server.mjs,
//! `eventStreamResume.mjs`).
//!
//! Authorization is re-read on every iteration and again after every upstream
//! read: a stream outlives its own request, so a revoked phone stops
//! receiving at the next step, and a batch fetched before the revocation is
//! never written to it.

use super::paging::{checked_bridge_page_outcome, read_bridge_run_event_detail, read_bridge_run_events_page, read_detail_event, ExpectedDetail, ExpectedPage, Gap};
use super::query::PageRead;
use super::resume::{read_last_event_id, resume_plan, ResumePlan, MAX_REPLAY_BYTES, MAX_REPLAY_EVENTS};
use super::sse::{sse_channel, sse_event, SseWriter};
use super::text_delta::sha256_hex;
use crate::policy::dispatch::{json_response, BoxFuture, Log, RouteBody, RouteResponse};
use crate::policy::js::{encode_query, js_number, number_value, parse_json, Query};
use bytes::Bytes;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;

/// One upstream answer, as text.
#[derive(Clone, Debug)]
pub struct Upstream {
    pub status: u16,
    pub text: String,
}

/// The guarded upstream GET the delivery loops use. The implementation
/// applies [`crate::policy::is_upstream_request_allowed`] before every read.
pub trait UpstreamRead: Send + Sync + 'static {
    fn get(&self, path: String) -> BoxFuture<'static, Result<Upstream, String>>;
}

/// Is the device behind this request still paired? Read live every time.
pub type Authorized = Arc<dyn Fn() -> bool + Send + Sync>;

/// Clock in milliseconds (injectable for the heartbeat test).
pub type NowMs = Arc<dyn Fn() -> u64 + Send + Sync>;

#[derive(Clone)]
pub struct StreamTiming {
    /// How often a stream or long poll re-reads the upstream.
    pub poll_interval: Duration,
    /// Idle gap after which the stream writes an SSE comment (agent C: 20 s).
    pub heartbeat_idle_ms: u64,
    /// The longest a long poll holds a request.
    pub long_poll_max_wait_ms: u64,
    pub now_ms: NowMs,
}

impl Default for StreamTiming {
    fn default() -> Self {
        let start = std::time::Instant::now();
        StreamTiming {
            poll_interval: Duration::from_millis(500),
            heartbeat_idle_ms: super::resume::HEARTBEAT_IDLE_MS,
            long_poll_max_wait_ms: 25_000,
            now_ms: Arc::new(move || start.elapsed().as_millis() as u64),
        }
    }
}

/// `parseLongPollWait`: 0 means "answer at once".
pub fn parse_long_poll_wait(raw: Option<&str>, max_ms: u64) -> u64 {
    let value = raw.map(|raw| js_number(&Value::String(raw.to_owned()))).unwrap_or(0.0);
    if !value.is_finite() || value <= 0.0 {
        return 0;
    }
    (value.floor() as u64).min(max_ms)
}

/// Extract the event list from a legacy `list_events` response.
pub fn read_events(text: &str) -> Vec<Value> {
    parse_json(text.as_bytes()).and_then(|v| v.get("events").and_then(Value::as_array).cloned()).unwrap_or_default()
}

fn long_poll_answer(status: u16, text: String, extra: Option<(&'static str, String)>) -> RouteResponse {
    let mut headers = vec![
        ("Content-Type", "application/json; charset=utf-8".to_owned()),
        ("Cache-Control", "no-store".to_owned()),
        ("x-codevalanche-long-poll", "1".to_owned()),
    ];
    headers.extend(extra);
    RouteResponse { status, headers, body: RouteBody::full(text) }
}

/// What a long poll waits on.
pub struct LongPoll {
    pub route_id: &'static str,
    pub wait_ms: u64,
    pub since: Option<String>,
    pub fingerprint: Option<String>,
    pub page_read: Option<PageRead>,
    pub run_id: Option<String>,
    /// Rewrites the answer text (catalog text deltas) after the wait decided.
    pub encode: Option<Box<dyn Fn(u16, String) -> String + Send + Sync>>,
}

/// `handleBridgeLongPoll`: hold the request until the answer CHANGES (a newer
/// event seq, a different catalog fingerprint) or the window closes.
pub async fn long_poll(upstream: &dyn UpstreamRead, path: &str, poll: LongPoll, authorized: Authorized, timing: &StreamTiming, log: &Log) -> RouteResponse {
    let started = (timing.now_ms)();
    let page = poll.page_read.as_ref().filter(|read| read.is_paged());
    let since_seq = match page {
        Some(PageRead::Page { after_seq, .. }) => *after_seq as f64,
        _ => poll.since.as_deref().map(|s| js_number(&Value::String(s.to_owned()))).filter(|n| n.is_finite()).unwrap_or(0.0),
    };
    let run_id = poll.run_id.as_deref().unwrap_or("");
    loop {
        if !authorized() {
            log("long_poll_authorization_lost", json!({ "routeId": poll.route_id }));
            return json_response(401, &json!({ "ok": false, "error": "unauthorized" }));
        }
        let answer = match upstream.get(path.to_owned()).await {
            Ok(answer) => answer,
            Err(message) => {
                log("upstream_error", json!({ "message": message, "path": path }));
                return json_response(502, &json!({ "ok": false, "error": "upstream_unreachable" }));
            }
        };
        let (status, text, checked) = checked_bridge_page_outcome(answer.status, answer.text, page, run_id);
        if !authorized() {
            return json_response(401, &json!({ "ok": false, "error": "unauthorized" }));
        }
        if status != 200 {
            return long_poll_answer(status, text, None);
        }
        let elapsed = (timing.now_ms)().saturating_sub(started);
        let encode = |text: String| match &poll.encode {
            Some(encode) => encode(status, text),
            None => text,
        };
        if poll.route_id == "run-events" {
            let latest = match &checked {
                Some(page) => page.head_seq as f64,
                None => read_events(&text).iter().map(|e| js_number(e.get("seq").unwrap_or(&Value::Null))).filter(|n| !n.is_nan()).fold(0.0, f64::max),
            };
            let gap = checked.as_ref().is_some_and(|page| page.gap.is_some());
            if latest > since_seq || gap || elapsed >= poll.wait_ms {
                return long_poll_answer(200, encode(text), Some(("x-codevalanche-latest-seq", format_number(latest))));
            }
        } else {
            let current = sha256_hex(text.as_bytes());
            if poll.fingerprint.as_deref() != Some(current.as_str()) || elapsed >= poll.wait_ms {
                return long_poll_answer(200, encode(text), Some(("x-codevalanche-fingerprint", current)));
            }
        }
        tokio::time::sleep(timing.poll_interval).await;
    }
}

/// `String(number)` for the integral numbers these headers carry.
fn format_number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

fn sse_headers() -> Vec<(&'static str, String)> {
    vec![
        ("Content-Type", "text/event-stream; charset=utf-8".to_owned()),
        ("Cache-Control", "no-store".to_owned()),
        ("Connection", "keep-alive".to_owned()),
        ("X-Accel-Buffering", "no".to_owned()),
    ]
}

/// How long a client may take nothing before a backlog stops waiting for it.
const READER_STALL: Duration = Duration::from_secs(3);

/// The legacy SSE stream (`handleStream`) with agent C's resume: a client that
/// sends `Last-Event-ID` gets replay-or-snapshot and `id:` lines; the
/// outbound budget disconnects a client that stopped reading.
pub fn legacy_stream(upstream: Arc<dyn UpstreamRead>, device_id: String, path: String, since: Option<String>, last_event_id: Option<String>, authorized: Authorized, timing: StreamTiming, log: Log) -> RouteResponse {
    let (mut writer, body) = sse_channel();
    tokio::spawn(async move {
        let resume_from = read_last_event_id(last_event_id.as_deref());
        let since = since.map(|s| js_number(&Value::String(s))).filter(|n| n.is_finite()).unwrap_or(0.0);
        let mut delivered = resume_from.map_or(since, |seq| seq as f64);
        let mut resuming = resume_from.is_some();
        let mut last_write = (timing.now_ms)();
        let write = |writer: &mut SseWriter, chunk: Bytes, log: &Log| -> bool {
            let ok = writer.write_budgeted(chunk);
            if let Some(sizes) = writer.over_budget().filter(|_| !ok) {
                log("stream_client_over_budget", json!({ "deviceId": device_id, "queuedItems": sizes.queued_items, "queuedBytes": sizes.queued_bytes }));
            }
            ok
        };
        if !write(&mut writer, sse_event("open", &json!({ "since": number_value(delivered) }), None), &log) {
            return;
        }
        while writer.is_open() {
            if !authorized() {
                log("stream_authorization_lost", json!({ "phase": "before_poll" }));
                write(&mut writer, sse_event("error", &json!({ "message": "unauthorized" }), None), &log);
                break;
            }
            let answer = tokio::select! {
                answer = upstream.get(path.clone()) => answer,
                () = writer.closed() => break,
            };
            let answer = match answer {
                Ok(answer) => answer,
                Err(message) => {
                    write(&mut writer, sse_event("error", &json!({ "message": "upstream_unreachable" }), None), &log);
                    log("stream_upstream_error", json!({ "message": message }));
                    break;
                }
            };
            if answer.status != 200 {
                write(&mut writer, sse_event("error", &json!({ "message": "upstream_status", "status": answer.status }), None), &log);
                break;
            }
            if !authorized() {
                log("stream_authorization_lost", json!({ "phase": "before_write" }));
                write(&mut writer, sse_event("error", &json!({ "message": "unauthorized" }), None), &log);
                break;
            }
            let events = read_events(&answer.text);
            let mut fresh: Vec<&Value> = events.iter().filter(|e| js_number(e.get("seq").unwrap_or(&Value::Null)) > delivered).collect();
            if resuming {
                resuming = false;
                let last = delivered.max(0.0) as u64;
                if let ResumePlan::Snapshot { head_seq, latest, skipped } = resume_plan(&events, last, MAX_REPLAY_EVENTS, MAX_REPLAY_BYTES) {
                    let snapshot = json!({ "since": last, "headSeq": head_seq, "skipped": skipped, "latest": latest });
                    if !write(&mut writer, sse_event("snapshot", &snapshot, Some(head_seq)), &log) {
                        break;
                    }
                    delivered = head_seq as f64;
                    fresh.clear();
                    last_write = (timing.now_ms)();
                }
            }
            let mut open = true;
            let mut reading = true;
            for event in fresh {
                // A reader that keeps up gets the whole backlog; one that stopped
                // reading still meets the outbound budget.
                reading = reading && writer.make_room(READER_STALL).await;
                if !authorized() {
                    log("stream_authorization_lost", json!({ "phase": "backlog" }));
                    write(&mut writer, sse_event("error", &json!({ "message": "unauthorized" }), None), &log);
                    open = false;
                    break;
                }
                let seq = js_number(event.get("seq").unwrap_or(&Value::Null));
                let id = (resume_from.is_some() && seq.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&seq)).then_some(seq as u64);
                if !write(&mut writer, sse_event("agent_event", event, id), &log) {
                    open = false;
                    break;
                }
                if seq > delivered {
                    delivered = seq;
                }
                last_write = (timing.now_ms)();
            }
            if !open {
                break;
            }
            if (timing.now_ms)().saturating_sub(last_write) >= timing.heartbeat_idle_ms {
                if !write(&mut writer, Bytes::from_static(b": keepalive\n\n"), &log) {
                    break;
                }
                last_write = (timing.now_ms)();
            }
            tokio::select! {
                () = tokio::time::sleep(timing.poll_interval) => {}
                () = writer.closed() => break,
            }
        }
        writer.close();
    });
    RouteResponse { status: 200, headers: sse_headers(), body: RouteBody::Sse(body) }
}

/// `deliverBridgeRunEventDetail`: stream a gap in bounded chunks; only its
/// complete, validated bytes authorize moving the cursor past it.
async fn deliver_detail(gap: &Gap, base_path: &str, upstream: &dyn UpstreamRead, authorized: &Authorized, writer: &mut SseWriter) -> Result<(), &'static str> {
    if gap.bytes > 512 * 1024 * 1024 {
        return Err("detail_too_large");
    }
    let mut hash = Sha256::new();
    let mut bytes: Vec<u8> = Vec::new();
    let mut offset = 0u64;
    let mut sha256: Option<String> = None;
    while offset < gap.bytes {
        if !authorized() || !writer.is_open() {
            return Err("unauthorized");
        }
        let seq = gap.reference.seq.to_string();
        let at = offset.to_string();
        let mut pairs = vec![("pageVersion", "1"), ("seq", seq.as_str()), ("offset", at.as_str())];
        if let Some(journal) = gap.reference.journal_log_id.as_deref() {
            pairs.push(("journalLogId", journal));
        }
        let answer = upstream.get(format!("{base_path}/detail?{}", encode_query(pairs))).await.map_err(|_| "detail_unavailable")?;
        if answer.status != 200 {
            return Err("detail_unavailable");
        }
        if !authorized() || !writer.is_open() {
            return Err("unauthorized");
        }
        let expected = ExpectedDetail { reference: &gap.reference, bytes: Some(gap.bytes), offset, sha256: sha256.as_deref(), allow_returned_journal: false };
        let chunk = read_bridge_run_event_detail(&answer.text, &expected)?;
        hash.update(&chunk.bytes);
        bytes.extend_from_slice(&chunk.bytes);
        sha256 = Some(chunk.sha256.clone());
        offset = chunk.next_offset;
        if !writer.write_paced(sse_event("event_detail", &chunk.response, None)).await || !authorized() {
            return Err("stream_closed");
        }
    }
    let digest: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if Some(digest) != sha256 {
        return Err("detail_digest_mismatch");
    }
    read_detail_event(&bytes, gap)
}

/// `handleBridgePagedStream`: pages in order, each gap delivered whole before
/// the cursor moves beyond it.
pub fn paged_stream(upstream: Arc<dyn UpstreamRead>, path: String, run_id: String, page_size: u64, after_seq: u64, authorized: Authorized, timing: StreamTiming) -> RouteResponse {
    let (mut writer, body) = sse_channel();
    tokio::spawn(async move {
        let mut delivered = after_seq;
        let (base_path, search) = path.split_once('?').unwrap_or((path.as_str(), ""));
        let mut query = Query::parse(search);
        let still = |writer: &SseWriter| writer.is_open() && authorized();
        if !(still(&writer) && writer.write_paced(sse_event("open", &json!({ "since": delivered, "pageVersion": 1 }), None)).await) {
            return;
        }
        loop {
            if !still(&writer) {
                break;
            }
            let after = delivered.to_string();
            query.0.retain(|(key, _)| key != "afterSeq");
            query.0.insert(0, ("afterSeq".to_owned(), after));
            let request = format!("{base_path}?{}", encode_query(query.0.iter().map(|(k, v)| (k.as_str(), v.as_str()))));
            let answer = tokio::select! {
                answer = upstream.get(request) => answer,
                () = writer.closed() => break,
            };
            if !still(&writer) {
                break;
            }
            let answer = match answer {
                Ok(answer) => answer,
                Err(_) => {
                    writer.write_paced(sse_event("error", &json!({ "message": "upstream_unreachable" }), None)).await;
                    break;
                }
            };
            if answer.status != 200 {
                writer.write_paced(sse_event("error", &json!({ "message": "upstream_status", "status": answer.status }), None)).await;
                break;
            }
            let page = match read_bridge_run_events_page(&answer.text, &ExpectedPage { run_id: &run_id, after_seq: delivered, page_size }) {
                Ok(page) => page,
                Err(error) => {
                    writer.write_paced(sse_event("error", &json!({ "message": error }), None)).await;
                    break;
                }
            };
            if !(still(&writer) && writer.write_paced(sse_event("events_page", &page.response, None)).await) {
                break;
            }
            delivered = page.last_event_seq.unwrap_or(delivered);
            if let Some(gap) = &page.gap {
                if let Err(error) = deliver_detail(gap, base_path, upstream.as_ref(), &authorized, &mut writer).await {
                    if still(&writer) {
                        writer.write_paced(sse_event("error", &json!({ "message": error }), None)).await;
                    }
                    break;
                }
                delivered = gap.reference.seq;
            }
            if page.complete {
                tokio::select! {
                    () = tokio::time::sleep(timing.poll_interval) => {}
                    () = writer.closed() => break,
                }
            }
        }
        writer.close();
    });
    RouteResponse { status: 200, headers: sse_headers(), body: RouteBody::Sse(body) }
}
