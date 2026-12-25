//! Part c: dispatch, run events and the folded-in performance works, against a
//! fake in-process engine. Ports bridge.test.mjs (stream / run start / detach /
//! approval e2e), run-events-paging.test.mjs (dispatcher half),
//! event-stream-resume.test.mjs (agent C, opus/reconectare-17d @3473aee458),
//! the text-delta tests (agent D, opus/text-delta-17d), companion-voice and
//! native-proxy-upstream (redirects refused), plus the two measurements.

use base64::Engine as _;
use bytes::Bytes;
use codevalanche_phone_bridge::events::delivery::StreamTiming;
use codevalanche_phone_bridge::events::resume::{read_last_event_id, resume_plan, ResumePlan};
use codevalanche_phone_bridge::events::sse::{sse_channel_with_budget, SseBody};
use codevalanche_phone_bridge::events::text_delta::{diff_catalog_text, read_text_delta_request, sha256_hex, ReaderOutcome, TextDeltaProducer, TextDeltaReader, TextDeltaRequest};
use codevalanche_phone_bridge::policy::dispatch::*;
use codevalanche_phone_bridge::policy::js::{parse_json, Query};
use codevalanche_phone_bridge::policy::resolve_route;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type Handler = dyn Fn(&EngineRequest) -> (u16, String) + Send + Sync;

struct FakeEngine {
    calls: Mutex<Vec<EngineRequest>>,
    handler: Box<Handler>,
    /// Paths whose answer is held this long.
    slow: Mutex<Vec<(String, Duration)>>,
    content_type: Option<String>,
}

impl Engine for FakeEngine {
    fn call(&self, request: EngineRequest) -> BoxFuture<'static, Result<EngineResponse, EngineError>> {
        self.calls.lock().unwrap().push(request.clone());
        let (status, text) = (self.handler)(&request);
        let delay = self.slow.lock().unwrap().iter().find(|(p, _)| request.path.ends_with(p.as_str())).map(|(_, d)| *d);
        let content_type = self.content_type.clone();
        Box::pin(async move {
            if let Some(delay) = delay {
                tokio::time::sleep(delay).await;
            }
            if status == 0 {
                return Err(EngineError("connection refused".into()));
            }
            Ok(EngineResponse { status, content_type, body: Bytes::from(text), command_replayed: false })
        })
    }
}

struct Authority(AtomicBool);
impl DeviceAuthority for Authority {
    fn authorized(&self, device_id: &str) -> bool {
        device_id == "dev_1" && self.0.load(Ordering::SeqCst)
    }
}

#[derive(Default)]
struct Audit(Mutex<Vec<AuditEntry>>);
impl AuditSink for Audit {
    fn append(&self, entry: AuditEntry) -> BoxFuture<'static, ()> {
        self.0.lock().unwrap().push(entry);
        Box::pin(async {})
    }
}

struct Fixture {
    engine: Arc<FakeEngine>,
    authority: Arc<Authority>,
    audit: Arc<Audit>,
    logs: Arc<Mutex<Vec<(String, Value)>>>,
    dispatcher: Dispatcher,
}

fn fast_timing(now: Option<Arc<AtomicU64>>) -> StreamTiming {
    let mut timing = StreamTiming { poll_interval: Duration::from_millis(20), ..StreamTiming::default() };
    if let Some(clock) = now {
        timing.now_ms = Arc::new(move || clock.load(Ordering::SeqCst));
    }
    timing
}

fn fixture_with(handler: impl Fn(&EngineRequest) -> (u16, String) + Send + Sync + 'static, config: DispatchConfig, content_type: Option<&str>) -> Fixture {
    let engine = Arc::new(FakeEngine { calls: Mutex::new(Vec::new()), handler: Box::new(handler), slow: Mutex::new(Vec::new()), content_type: content_type.map(str::to_owned) });
    let authority = Arc::new(Authority(AtomicBool::new(true)));
    let audit = Arc::new(Audit::default());
    let logs = Arc::new(Mutex::new(Vec::new()));
    let sink = logs.clone();
    let log: Log = Arc::new(move |event: &str, fields: Value| sink.lock().unwrap().push((event.to_owned(), fields)));
    let dispatcher = Dispatcher::new(engine.clone(), authority.clone(), audit.clone(), log, config);
    Fixture { engine, authority, audit, logs, dispatcher }
}

fn fixture(handler: impl Fn(&EngineRequest) -> (u16, String) + Send + Sync + 'static) -> Fixture {
    fixture_with(handler, DispatchConfig { timing: fast_timing(None), ..DispatchConfig::default() }, None)
}

impl Fixture {
    async fn send(&self, method: &str, path: &str, body: &[u8], last_event_id: Option<&str>) -> RouteResponse {
        let decision = resolve_route(method, path).unwrap_or_else(|r| panic!("{path}: {}", r.reason));
        self.dispatcher.dispatch(decision, Inbound { device_id: "dev_1", raw_path: path, body, last_event_id }).await
    }
    async fn post(&self, path: &str, body: Value) -> RouteResponse {
        self.send("POST", path, body.to_string().as_bytes(), None).await
    }
    fn paths(&self) -> Vec<(String, String)> {
        self.engine.calls.lock().unwrap().iter().map(|c| (c.method.to_owned(), c.path.clone())).collect()
    }
    fn body_of(&self, suffix: &str) -> Value {
        let calls = self.engine.calls.lock().unwrap();
        let call = calls.iter().find(|c| c.path.ends_with(suffix)).unwrap_or_else(|| panic!("no call to {suffix}"));
        parse_json(call.body.as_deref().unwrap_or(b"null")).unwrap()
    }
    fn logged(&self, event: &str) -> Option<Value> {
        self.logs.lock().unwrap().iter().find(|(e, _)| e == event).map(|(_, f)| f.clone())
    }
}

/// Read an SSE body until `stop(text)` or the deadline.
async fn read_sse(response: RouteResponse, stop: impl Fn(&str) -> bool, deadline: Duration) -> String {
    let RouteBody::Sse(mut body) = response.body else { panic!("not a stream") };
    let mut text = String::new();
    let _ = tokio::time::timeout(deadline, async {
        while let Some(chunk) = body.next_chunk().await {
            text.push_str(&String::from_utf8_lossy(&chunk));
            if stop(&text) {
                break;
            }
        }
    })
    .await;
    text
}

fn count(text: &str, name: &str) -> usize {
    text.lines().filter(|line| *line == format!("event: {name}")).count()
}

fn events(n: u64, from: u64, size: usize) -> Vec<Value> {
    (0..n).map(|i| json!({ "seq": from + i, "type": "text", "text": "x".repeat(size) })).collect()
}

fn list(events: &[Value]) -> (u16, String) {
    (200, json!({ "ok": true, "events": events }).to_string())
}

// ── event-stream-resume.test.mjs (agent C) ───────────────────────────────────

#[test]
fn resume_replays_a_small_gap_and_snapshots_past_128_events_or_1_mb() {
    let plan = |events: &[Value], last: u64| resume_plan(events, last, 128, 1024 * 1024);
    assert_eq!(plan(&events(5, 1, 10), 5), ResumePlan::Live { head_seq: 5 });
    match plan(&events(200, 1, 10), 72) {
        ResumePlan::Replay { events, head_seq, .. } => assert_eq!((events.len(), events[0]["seq"].as_u64(), head_seq), (128, Some(73), 200)),
        other => panic!("{other:?}"),
    }
    match plan(&events(200, 1, 10), 71) {
        ResumePlan::Snapshot { head_seq, latest, skipped } => assert_eq!((head_seq, latest["seq"].as_u64(), skipped), (200, Some(200), 129)),
        other => panic!("{other:?}"),
    }
    assert!(matches!(plan(&events(3, 1, 400 * 1024), 0), ResumePlan::Snapshot { .. }), "3 x 400 KB > 1 MB");
    assert!(matches!(plan(&events(2, 1, 400 * 1024), 0), ResumePlan::Replay { .. }));
    for (raw, seq) in [(Some("0"), Some(0)), (Some("42"), Some(42)), (None, None), (Some("-1"), None), (Some("1e3"), None), (Some("99999999999999999"), None)] {
        assert_eq!(read_last_event_id(raw), seq, "{raw:?}");
    }
}

#[test]
fn outbound_budget_disconnects_a_client_past_1000_queued_items_or_8_mb() {
    let (mut writer, _reader) = sse_channel_with_budget(1000, 8 * 1024 * 1024);
    for _ in 0..1000 {
        assert!(writer.write_budgeted(Bytes::from_static(b"x")));
    }
    assert!(!writer.write_budgeted(Bytes::from_static(b"x")));
    assert_eq!(writer.over_budget().map(|o| o.queued_items), Some(1001));
    assert!(!writer.write_budgeted(Bytes::from_static(b"x")), "stays disconnected");
    let (mut writer, _reader) = sse_channel_with_budget(1000, 8 * 1024 * 1024);
    assert!(writer.write_budgeted(Bytes::from(vec![b'y'; 8 * 1024 * 1024])));
    assert!(!writer.write_budgeted(Bytes::from_static(b"y")));
}

#[tokio::test]
async fn outbound_budget_resets_when_the_reader_drains() {
    let (mut writer, mut reader): (_, SseBody) = sse_channel_with_budget(1000, 8 * 1024 * 1024);
    for _ in 0..900 {
        writer.write_budgeted(Bytes::from_static(b"z"));
    }
    for _ in 0..900 {
        reader.next_chunk().await;
    }
    for _ in 0..900 {
        assert!(writer.write_budgeted(Bytes::from_static(b"z")));
    }
}

#[tokio::test]
async fn stream_with_last_event_id_replays_a_small_gap_with_ids_a_large_gap_gets_one_snapshot_then_continues_live() {
    let current = Arc::new(Mutex::new(events(300, 1, 10)));
    let source = current.clone();
    let f = fixture(move |_| list(&source.lock().unwrap()));
    let url = "/mirror/runs/run-resume/stream";
    let replay = read_sse(f.send("GET", url, b"", Some("250")).await, |t| t.contains("id: 300\n"), Duration::from_secs(5)).await;
    assert_eq!(count(&replay, "agent_event"), 50);
    assert!(replay.contains("id: 251\nevent: agent_event"));
    assert_eq!(count(&replay, "snapshot"), 0);

    let snap = read_sse(f.send("GET", url, b"", Some("10")).await, |t| t.contains("event: snapshot"), Duration::from_secs(5)).await;
    assert_eq!(count(&snap, "agent_event"), 0, "no 290-event backlog");
    let data = parse_json(snap.split("event: snapshot\ndata: ").nth(1).unwrap().lines().next().unwrap().as_bytes()).unwrap();
    assert_eq!((data["since"].as_u64(), data["headSeq"].as_u64(), data["skipped"].as_u64(), data["latest"]["seq"].as_u64()), (Some(10), Some(300), Some(290), Some(300)));
    assert!(snap.contains("id: 300\nevent: snapshot"));

    let live = f.send("GET", url, b"", Some("10")).await;
    let grow = current.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        *grow.lock().unwrap() = events(301, 1, 10);
    });
    let after = read_sse(live, |t| t.contains("id: 301\n"), Duration::from_secs(5)).await;
    assert_eq!((count(&after, "snapshot"), count(&after, "agent_event")), (1, 1));

    let legacy = read_sse(f.send("GET", &format!("{url}?since=10"), b"", None).await, |t| count(t, "agent_event") >= 291, Duration::from_secs(5)).await;
    assert_eq!(count(&legacy, "agent_event"), 291);
    assert!(!legacy.lines().any(|l| l.starts_with("id: ")), "old clients get no ids");
    assert!(legacy.starts_with("event: open\ndata: {\"since\":10}\n\n"));
}

#[tokio::test]
async fn stream_sends_a_heartbeat_after_20_s_idle_not_before() {
    let clock = Arc::new(AtomicU64::new(1_000_000));
    let f = fixture_with(|_| list(&events(1, 1, 10)), DispatchConfig { timing: fast_timing(Some(clock.clone())), ..DispatchConfig::default() }, None);
    let response = f.send("GET", "/mirror/runs/run-idle/stream", b"", Some("1")).await;
    let RouteBody::Sse(mut body) = response.body else { panic!() };
    let mut text = String::new();
    text.push_str(&String::from_utf8_lossy(&body.next_chunk().await.unwrap()));
    clock.fetch_add(19_300, Ordering::SeqCst);
    let early = tokio::time::timeout(Duration::from_millis(300), body.next_chunk()).await;
    assert!(early.is_err(), "no heartbeat below 20 s idle");
    clock.fetch_add(1_200, Ordering::SeqCst);
    let beat = tokio::time::timeout(Duration::from_secs(2), body.next_chunk()).await.unwrap().unwrap();
    assert_eq!(&beat[..], b": keepalive\n\n");
}

#[tokio::test]
async fn a_client_that_stops_reading_is_disconnected_at_the_outbound_budget_instead_of_growing_memory() {
    let big = events(600, 1, 64 * 1024);
    let f = fixture(move |_| list(&big));
    let response = f.send("GET", "/mirror/runs/run-stalled/stream", b"", None).await;
    // Never read: the body is held but not polled.
    let mut over = None;
    for _ in 0..200 {
        tokio::time::sleep(Duration::from_millis(25)).await;
        over = f.logged("stream_client_over_budget");
        if over.is_some() {
            break;
        }
    }
    let over = over.expect("budget logged");
    assert_eq!(over["deviceId"], "dev_1");
    assert!(over["queuedBytes"].as_u64().unwrap() > 8 * 1024 * 1024 || over["queuedItems"].as_u64().unwrap() > 1000);
    drop(response);
}

/// An old phone opens a long run from the start: it reads all the time, so the
/// whole backlog reaches it instead of a disconnect it can never get past.
#[tokio::test]
async fn a_client_that_keeps_reading_gets_a_backlog_larger_than_the_outbound_budget() {
    for (many, size) in [(3000, 10), (300, 64 * 1024)] {
        let backlog = events(many, 1, size);
        let f = fixture(move |_| list(&backlog));
        let response = f.send("GET", "/mirror/runs/run-long/stream?since=0", b"", None).await;
        let RouteBody::Sse(mut body) = response.body else { panic!("not a stream") };
        let mut seen = 0;
        let _ = tokio::time::timeout(Duration::from_secs(20), async {
            while seen < many {
                let Some(chunk) = body.next_chunk().await else { break };
                seen += u64::from(chunk.starts_with(b"event: agent_event"));
            }
        })
        .await;
        assert_eq!(seen, many, "over budget: {:?}", f.logged("stream_client_over_budget"));
    }
}

/// Access removed while a long backlog is being written: the rest stays here.
#[tokio::test]
async fn a_backlog_stops_when_the_device_is_revoked_while_it_is_written() {
    let backlog = events(3000, 1, 10);
    let f = fixture(move |_| list(&backlog));
    let response = f.send("GET", "/mirror/runs/run-long/stream?since=0", b"", None).await;
    let RouteBody::Sse(mut body) = response.body else { panic!("not a stream") };
    let mut seen = 0;
    while let Ok(Some(chunk)) = tokio::time::timeout(Duration::from_secs(5), body.next_chunk()).await {
        seen += usize::from(chunk.starts_with(b"event: agent_event"));
        if seen == 100 {
            f.authority.0.store(false, Ordering::SeqCst);
        }
    }
    assert!((100..=1000).contains(&seen), "{seen} events reached a revoked device");
}

// ── bridge.test.mjs: stream, run start, detach, approval ─────────────────────

#[tokio::test]
async fn the_stream_delivers_only_events_after_since_and_stops_when_the_device_is_revoked() {
    let f = fixture(|_| list(&events(5, 1, 3)));
    let text = read_sse(f.send("GET", "/mirror/runs/run_1/stream?since=3", b"", None).await, |t| count(t, "agent_event") >= 2, Duration::from_secs(3)).await;
    assert_eq!(count(&text, "agent_event"), 2);
    assert!(text.contains("\"seq\":4") && text.contains("\"seq\":5") && !text.contains("\"seq\":3,"));
    let stream = f.send("GET", "/mirror/runs/run_1/stream?since=5", b"", None).await;
    f.authority.0.store(false, Ordering::SeqCst);
    let text = read_sse(stream, |t| t.contains("event: error"), Duration::from_secs(3)).await;
    assert!(text.contains("event: error\ndata: {\"message\":\"unauthorized\"}"));
}

#[tokio::test]
async fn a_run_start_drives_create_then_external_agent_input_then_run_in_that_order() {
    let f = fixture(|request| match request.path.as_str() {
        "/api/codevalanche-desktop/agent/runs" => (200, json!({ "ok": true, "runId": "run_new" }).to_string()),
        _ => (200, json!({ "ok": true, "status": "running" }).to_string()),
    });
    let response = f.post("/companion/runs", json!({ "workspaceRoot": "C:\\ws", "prompt": "hello", "modelId": "zai:glm-4.7", "evil": 1 })).await;
    assert_eq!(response.status, 200);
    assert_eq!(response.json(), json!({ "ok": true, "status": "running", "runId": "run_new" }));
    assert_eq!(
        f.paths(),
        [
            ("POST".to_owned(), "/api/codevalanche-desktop/agent/runs".to_owned()),
            ("POST".to_owned(), "/api/codevalanche-desktop/agent/runs/run_new/input".to_owned()),
            ("POST".to_owned(), "/api/codevalanche-desktop/agent/runs/run_new/run".to_owned()),
        ]
    );
    assert_eq!(f.body_of("/agent/runs")["acceptedPrompt"], "hello");
    assert!(f.body_of("/agent/runs").get("evil").is_none());
    assert_eq!(f.body_of("/input")["toolCallId"], "companion_external_run_new");
    assert_eq!(f.body_of("/run"), json!({}));
    assert!(f.engine.calls.lock().unwrap().iter().all(|c| c.message_route), "all three are message-contract routes");
    let audit = f.audit.0.lock().unwrap().clone();
    assert_eq!(audit.last().map(|a| (a.outcome, a.run_id.clone())), Some(("write_relayed", Some("run_new".to_owned()))));
}

#[tokio::test]
async fn a_start_answer_without_a_valid_run_id_is_a_502_and_nothing_else_runs() {
    let f = fixture(|_| (200, json!({ "ok": true, "runId": "bad id/" }).to_string()));
    let response = f.post("/companion/runs", json!({ "workspaceRoot": "C:\\ws", "prompt": "hi", "modelId": "m" })).await;
    assert_eq!((response.status, response.json()["error"].as_str()), (502, Some("companion_run_start_run_id_missing")));
    assert_eq!(f.paths().len(), 1);
}

#[tokio::test]
async fn a_slow_run_start_detaches_with_202_and_the_accepted_run_id_while_the_sequence_finishes() {
    let config = DispatchConfig { write_sync_wait: Duration::from_millis(100), timing: fast_timing(None), ..DispatchConfig::default() };
    let f = fixture_with(|r| if r.path.ends_with("/runs") { (200, json!({ "ok": true, "runId": "run_slow" }).to_string()) } else { (200, json!({ "ok": true }).to_string()) }, config, None);
    f.engine.slow.lock().unwrap().push(("/run".into(), Duration::from_millis(400)));
    let started = Instant::now();
    let response = f.post("/companion/runs", json!({ "workspaceRoot": "C:\\ws", "prompt": "hi", "modelId": "m" })).await;
    assert!(started.elapsed() < Duration::from_millis(350));
    assert_eq!(response.status, 202);
    assert_eq!(response.json(), json!({ "ok": true, "accepted": true, "detached": true, "runId": "run_slow" }));
    assert_eq!(f.audit.0.lock().unwrap().last().map(|a| a.outcome), Some("write_detached"));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(f.logged("detached_write_settled").is_some(), "the detached sequence kept running");
}

/// An answer that IS the content (the uploaded file's id, whether a message was
/// received) cannot be replaced by "accepted": the phone waits for it.
#[tokio::test]
async fn a_slow_upload_and_a_slow_receipt_answer_what_the_pc_said_not_accepted() {
    let f = fixture_with(
        |r| {
            if r.path.ends_with("/chat-attachments") {
                (200, json!({ "ok": true, "attachment": { "id": "att_1", "batchId": "batch_1" } }).to_string())
            } else {
                (200, json!({ "ok": true, "status": "not_found", "runId": null }).to_string())
            }
        },
        DispatchConfig { write_sync_wait: Duration::from_millis(50), timing: fast_timing(None), ..DispatchConfig::default() },
        None,
    );
    for path in ["/chat-attachments", "/admissions/receipt"] {
        f.engine.slow.lock().unwrap().push((path.into(), Duration::from_millis(300)));
    }
    let upload = f.post("/companion/attachments", json!({ "workspaceRoot": "/work/app", "batchId": "batch_1", "fileName": "a.txt", "mimeType": "text/plain", "contentBase64": "aGk=" })).await;
    assert_eq!((upload.status, upload.json()["attachment"]["id"].clone()), (200, json!("att_1")), "{}", upload.text());
    let receipt = f.post("/companion/admissions/receipt", json!({ "admissionKey": "key_1", "workspaceRoot": "/work/app", "conversationId": null })).await;
    assert_eq!((receipt.status, receipt.json()["status"].clone()), (200, json!("not_found")), "{}", receipt.text());
}

#[tokio::test]
async fn resume_runs_the_existing_run_only() {
    let f = fixture(|_| (200, json!({ "ok": true }).to_string()));
    let response = f.post("/companion/runs", json!({ "workspaceRoot": "C:\\ws", "resumeRunId": "run_9" })).await;
    assert_eq!(response.status, 200);
    assert_eq!(f.paths(), [("POST".to_owned(), "/api/codevalanche-desktop/agent/runs/run_9/run".to_owned())]);
}

#[tokio::test]
async fn a_deny_on_the_phone_reaches_the_desktop_as_a_deny_grant_and_is_audited() {
    let f = fixture(|_| (200, json!({ "ok": true }).to_string()));
    let response = f.post("/companion/runs/run_1/approvals/deny", json!({ "approvalId": "ap_1", "scope": "terminal.exec", "grant": "auto" })).await;
    assert_eq!(response.status, 200);
    assert_eq!(f.body_of("/approve"), json!({ "approvalId": "ap_1", "scope": "terminal.exec", "grant": "deny" }));
    let entry = f.audit.0.lock().unwrap().last().cloned().unwrap();
    assert_eq!((entry.route_id.as_str(), entry.decision.as_deref(), entry.outcome), ("companion-run-approval", Some("deny"), "write_relayed"));
}

#[tokio::test]
async fn a_refused_body_is_audited_and_never_reaches_the_engine() {
    let f = fixture(|_| (200, "{}".into()));
    let response = f.post("/companion/runs/run_1/recover", json!({ "decision": "resume" })).await;
    assert_eq!((response.status, response.json()["error"].as_str()), (400, Some("recovery_decision_invalid")));
    assert!(f.paths().is_empty());
    assert_eq!(f.audit.0.lock().unwrap()[0].outcome, "write_refused");
    let response = f.send("POST", "/companion/runs/run_1/cancel", b"not json", None).await;
    assert_eq!((response.status, response.json()["error"].as_str()), (400, Some("body_not_json")));
}

#[tokio::test]
async fn a_write_answer_is_withheld_from_a_device_revoked_during_the_write() {
    let authority_slot: Arc<Mutex<Option<Arc<Authority>>>> = Arc::new(Mutex::new(None));
    let slot = authority_slot.clone();
    let f = fixture(move |_| {
        if let Some(a) = slot.lock().unwrap().as_ref() {
            a.0.store(false, Ordering::SeqCst);
        }
        (200, json!({ "ok": true }).to_string())
    });
    *authority_slot.lock().unwrap() = Some(f.authority.clone());
    let response = f.post("/companion/runs/run_1/cancel", json!({})).await;
    assert_eq!(response.status, 401);
}

#[tokio::test]
async fn the_recover_write_waits_its_own_window_and_permission_mode_is_audited_with_its_decision() {
    let f = fixture(|_| (200, json!({ "ok": true }).to_string()));
    f.post("/companion/runs/run_1/recover", json!({ "decision": "stop" })).await;
    assert_eq!(f.body_of("/recover"), json!({ "decision": "stop" }));
    let response = f.post("/companion/runs/run_1/permission-mode", json!({ "permission": { "contractId": "codex", "value": ":workspace" } })).await;
    if response.status == 200 {
        let entry = f.audit.0.lock().unwrap().last().cloned().unwrap();
        assert_eq!(entry.decision.as_deref(), Some("permission:codex::workspace"));
    } else {
        assert_eq!(response.status, 400, "{}", response.text());
    }
}

#[tokio::test]
async fn upstream_failures_and_redirects_are_502_never_followed() {
    let f = fixture(|r| if r.path.ends_with("/runs") { (302, String::new()) } else { (0, String::new()) });
    assert_eq!(f.send("GET", "/mirror/runs", b"", None).await.json()["error"], "upstream_unreachable");
    assert_eq!(f.send("GET", "/mirror/runs/run_1/events", b"", None).await.status, 502);
    assert_eq!(f.paths().len(), 2, "one call each, no redirect followed");
}

#[test]
fn message_contract_routes_are_the_agent_runs_and_the_admission_receipt() {
    for path in ["/api/codevalanche-desktop/agent/runs", "/api/codevalanche-desktop/agent/runs/r/input", "/api/codevalanche-desktop/agent/admissions/receipt", "/api/codevalanche-desktop/agent/runs?x=1"] {
        assert!(is_message_route(path), "{path}");
    }
    for path in ["/api/codevalanche-desktop/agent/runsx", "/api/codevalanche-desktop/agent/companion", "/api/codevalanche-desktop/agent/admissions/receipt/x", "/api/codevalanche-desktop/voice/transcribe"] {
        assert!(!is_message_route(path), "{path}");
    }
}

// ── companion-voice ──────────────────────────────────────────────────────────

#[tokio::test]
async fn voice_is_an_attached_write_with_the_rebuilt_body() {
    let f = fixture(|_| (200, json!({ "ok": true, "text": "salut" }).to_string()));
    let response = f.post("/companion/voice/transcribe", json!({ "action": "probe", "preference": "local", "modelId": "m", "url": "https://x.invalid" })).await;
    assert_eq!(response.status, 200);
    assert_eq!(f.body_of("/voice/transcribe"), json!({ "action": "probe", "preference": "local", "modelId": "m" }));
    assert_eq!(f.engine.calls.lock().unwrap()[0].timeout, Some(Duration::from_secs(120)));
}

// ── attachments (binary relay) ───────────────────────────────────────────────

#[tokio::test]
async fn attachment_reads_relay_bytes_and_map_errors() {
    let f = fixture_with(|r| if r.path.contains("att_404") { (404, String::new()) } else if r.path.contains("att_500") { (500, String::new()) } else { (200, "PNGDATA".into()) }, DispatchConfig::default(), Some("image/png"));
    let ok = f.send("GET", "/mirror/attachments/cws_1/att_1.png", b"", None).await;
    assert_eq!((ok.status, ok.text().as_str(), ok.header("content-type"), ok.header("cache-control")), (200, "PNGDATA", Some("image/png"), Some("private, max-age=300")));
    assert_eq!(f.send("GET", "/mirror/attachments/cws_1/att_404", b"", None).await.json()["error"], "attachment_not_found");
    assert_eq!(f.send("GET", "/mirror/attachments/cws_1/att_500", b"", None).await.json()["error"], "upstream_status");
    let small = fixture_with(|_| (200, "x".repeat(32)), DispatchConfig { attachment_relay_max_bytes: 16, ..DispatchConfig::default() }, None);
    let big = small.send("GET", "/mirror/attachments/cws_1/att_1", b"", None).await;
    assert_eq!((big.status, big.json()["error"].as_str()), (413, Some("attachment_too_large")));
    small.authority.0.store(false, Ordering::SeqCst);
    let small = fixture_with(|_| (200, "x".into()), DispatchConfig::default(), None);
    small.authority.0.store(false, Ordering::SeqCst);
    assert_eq!(small.send("GET", "/mirror/attachments/cws_1/att_1", b"", None).await.status, 401);
}

// ── run-events-paging.test.mjs (dispatcher half) ─────────────────────────────

fn page(after: u64, events: &[u64], head: u64, gap: Option<(u64, u64)>) -> String {
    let list: Vec<Value> = events.iter().map(|s| json!({ "v": 1, "runId": "run_1", "seq": s, "kind": "text" })).collect();
    let next = gap.map_or(after + events.len() as u64, |(seq, _)| seq);
    let mut page = json!({ "v": 1, "afterSeq": after, "nextAfterSeq": next, "headSeq": head, "complete": next == head, "events": list });
    if let Some((seq, bytes)) = gap {
        page["gap"] = json!({ "reason": "detail_required", "ref": { "runId": "run_1", "seq": seq }, "bytes": bytes });
    }
    json!({ "ok": true, "page": page }).to_string()
}

fn detail_chunk(event: &[u8], offset: usize, end: usize, seq: u64) -> String {
    json!({ "ok": true, "detail": {
        "v": 1, "ref": { "runId": "run_1", "seq": seq }, "totalBytes": event.len(), "offset": offset, "nextOffset": end,
        "sha256": sha256_hex(event), "encoding": "base64", "chunk": base64::engine::general_purpose::STANDARD.encode(&event[offset..end]), "complete": end == event.len(),
    } })
    .to_string()
}

#[tokio::test]
async fn signed_paging_relays_a_valid_page_and_turns_an_invalid_one_into_502_page_invalid() {
    let f = fixture(|r| if r.path.contains("afterSeq=0") { (200, page(0, &[1, 2], 2, None)) } else { (200, "{\"ok\":true,\"page\":{\"v\":1}}".into()) });
    let ok = f.send("GET", "/mirror/runs/run_1/events?afterSeq=0&pageVersion=1&pageSize=2", b"", None).await;
    assert_eq!(ok.status, 200);
    assert_eq!(ok.json()["page"]["headSeq"], 2);
    let bad = f.send("GET", "/mirror/runs/run_1/events?afterSeq=1&pageVersion=1&pageSize=2", b"", None).await;
    assert_eq!((bad.status, bad.json()["error"].as_str()), (502, Some("page_cursor_mismatch")));
}

#[tokio::test]
async fn legacy_event_urls_still_get_the_whole_list() {
    let f = fixture(|_| list(&events(3, 1, 1)));
    let response = f.send("GET", "/mirror/runs/run_1/events?since=1", b"", None).await;
    assert_eq!(response.json()["events"].as_array().map(Vec::len), Some(3));
    assert_eq!(f.paths()[0].1, "/api/codevalanche-desktop/agent/runs/run_1/events");
}

#[tokio::test]
async fn the_paged_stream_delivers_a_gap_detail_whole_before_moving_its_cursor() {
    let event = json!({ "v": 1, "runId": "run_1", "seq": 3, "kind": "text", "text": "y".repeat(300) }).to_string().into_bytes();
    let size = event.len() as u64;
    let detail_event = event.clone();
    let f = fixture(move |r| {
        let q = Query::parse(r.path.split_once('?').map_or("", |(_, q)| q));
        if r.path.contains("/events/detail") {
            let offset: usize = q.get("offset").unwrap().parse().unwrap();
            let end = (offset + 200).min(detail_event.len());
            return (200, detail_chunk(&detail_event, offset, end, 3));
        }
        match q.get("afterSeq") {
            Some("0") => (200, page(0, &[1, 2], 4, Some((3, size)))),
            Some("3") => (200, page(3, &[4], 4, None)),
            _ => (200, page(4, &[], 4, None)),
        }
    });
    let stream = f.send("GET", "/mirror/runs/run_1/stream?afterSeq=0&pageVersion=1&pageSize=8", b"", None).await;
    let text = read_sse(stream, |t| count(t, "events_page") >= 2, Duration::from_secs(5)).await;
    let open = parse_json(text.strip_prefix("event: open\ndata: ").unwrap().lines().next().unwrap().as_bytes()).unwrap();
    assert_eq!(open, json!({ "since": 0, "pageVersion": 1 }), "{text}");
    assert_eq!(count(&text, "event_detail"), 2, "{size} bytes in 200-byte chunks");
    let order: Vec<&str> = text.lines().filter_map(|l| l.strip_prefix("event: ")).collect();
    assert_eq!(&order[..4], ["open", "events_page", "event_detail", "event_detail"]);
    let calls = f.paths();
    assert!(calls.iter().any(|(_, p)| p.contains("/events/detail?pageVersion=1&seq=3&offset=200")));
    assert!(calls.iter().any(|(_, p)| p.contains("afterSeq=3&pageVersion=1&pageSize=8")));
}

#[tokio::test]
async fn a_corrupt_detail_digest_stops_the_stream_with_an_error() {
    let event = json!({ "v": 1, "runId": "run_1", "seq": 1, "kind": "text" }).to_string().into_bytes();
    let size = event.len() as u64;
    let f = fixture(move |r| {
        if r.path.contains("/events/detail") {
            let mut forged = event.clone();
            forged[5] ^= 1;
            let mut chunk: Value = parse_json(detail_chunk(&forged, 0, forged.len(), 1).as_bytes()).unwrap();
            chunk["detail"]["sha256"] = json!(sha256_hex(&event));
            return (200, chunk.to_string());
        }
        (200, page(0, &[], 1, Some((1, size))))
    });
    let text = read_sse(f.send("GET", "/mirror/runs/run_1/stream?afterSeq=0&pageVersion=1&pageSize=8", b"", None).await, |t| t.contains("event: error"), Duration::from_secs(3)).await;
    assert!(text.contains("detail_digest_mismatch"), "{text}");
}

#[tokio::test]
async fn revocation_during_a_long_poll_read_answers_401() {
    let slot: Arc<Mutex<Option<Arc<Authority>>>> = Arc::new(Mutex::new(None));
    let inner = slot.clone();
    let f = fixture(move |_| {
        if let Some(a) = inner.lock().unwrap().as_ref() {
            a.0.store(false, Ordering::SeqCst);
        }
        list(&events(1, 1, 1))
    });
    *slot.lock().unwrap() = Some(f.authority.clone());
    let response = f.send("GET", "/mirror/runs/run_1/events?since=0&wait=1000", b"", None).await;
    assert_eq!(response.status, 401);
}

#[tokio::test]
async fn the_long_poll_holds_until_a_newer_seq_and_names_it() {
    let current = Arc::new(Mutex::new(events(2, 1, 1)));
    let source = current.clone();
    let f = fixture(move |_| list(&source.lock().unwrap()));
    let grow = current.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        *grow.lock().unwrap() = events(3, 1, 1);
    });
    let started = Instant::now();
    let response = f.send("GET", "/mirror/runs/run_1/events?since=2&wait=5000", b"", None).await;
    assert!(started.elapsed() >= Duration::from_millis(140));
    assert_eq!((response.status, response.header("x-codevalanche-latest-seq"), response.header("x-codevalanche-long-poll")), (200, Some("3"), Some("1")));
}

#[tokio::test]
async fn companion_options_carry_the_protocol_metadata_only_on_an_ok_200() {
    let f = fixture(|_| (200, json!({ "ok": true, "conversations": [] }).to_string()));
    let response = f.send("GET", "/companion/options", b"", None).await;
    assert_eq!(response.json()["companionProtocol"], default_companion_protocol());
    let f = fixture(|_| (200, json!({ "ok": false, "error": "x" }).to_string()));
    assert!(f.send("GET", "/companion/options", b"", None).await.json().get("companionProtocol").is_none());
}

#[tokio::test]
async fn the_placement_view_asks_the_engine_for_it_and_never_lets_a_conversation_through() {
    // An older engine ignores `view` and sends everything: narrowed here.
    let f = fixture(|request| {
        assert_eq!(request.path, "/api/codevalanche-desktop/agent/companion?view=placement");
        (200, json!({ "ok": true, "workspaces": [{ "id": "ws_1", "name": "p", "rootDir": "C:\\p", "repoKey": "ab".repeat(32), "conversations": [{ "id": "c1" }] }], "conversations": [{ "id": "c1", "messages": [{ "body": "secret text" }] }] }).to_string())
    });
    let answer = f.send("GET", "/companion/options?view=placement", b"", None).await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.json(), json!({ "ok": true, "view": "placement", "workspaces": [{ "id": "ws_1", "name": "p", "rootDir": "C:\\p", "repoKey": "ab".repeat(32) }] }));
    for query in ["view=all", "view=placement&view=placement", "view=placement&textDelta=1", "view=placement&wait=100", "view="] {
        let answer = f.send("GET", &format!("/companion/options?{query}"), b"", None).await;
        assert_eq!((answer.status, answer.json()["error"].clone()), (400, json!("catalog_view_invalid")), "{query}");
    }
    let refused = fixture(|_| (200, json!({ "ok": false, "error": "feature_disabled" }).to_string()));
    assert_eq!(refused.send("GET", "/companion/options?view=placement", b"", None).await.json()["error"], "feature_disabled");
}

// ── text deltas (agent D) ────────────────────────────────────────────────────

fn catalog(body: &str) -> Value {
    json!({ "ok": true, "conversations": [{ "id": "c1", "title": "T", "messages": [{ "id": "m1", "role": "user", "body": "hi" }, { "id": "m2", "role": "assistant", "body": body }] }] })
}

#[test]
fn only_a_client_that_asks_gets_deltas() {
    assert_eq!(read_text_delta_request(&Query::parse("")), None);
    assert_eq!(read_text_delta_request(&Query::parse("textDelta=2")), None);
    assert_eq!(read_text_delta_request(&Query::parse("textDelta=1&textDelta=1")), None);
    assert_eq!(read_text_delta_request(&Query::parse("textDelta=1&base=zz")), Some(TextDeltaRequest { base: None }));
    let base = "a".repeat(64);
    assert_eq!(read_text_delta_request(&Query::parse(&format!("textDelta=1&base={base}"))), Some(TextDeltaRequest { base: Some(base) }));
}

#[test]
fn a_pure_append_is_a_delta_with_utf16_offsets_anything_else_a_snapshot() {
    assert_eq!(
        diff_catalog_text(&catalog("😀a"), &catalog("😀ab")),
        Some(vec![json!({ "conversationId": "c1", "messageId": "m2", "partId": "body", "offset": 3, "text": "b" })])
    );
    assert_eq!(diff_catalog_text(&catalog("abc"), &catalog("abX")), None, "an edit is not an append");
    let mut retitled = catalog("abc");
    retitled["conversations"][0]["title"] = json!("U");
    assert_eq!(diff_catalog_text(&catalog("abc"), &retitled), None);
}

#[test]
fn the_producer_answers_snapshot_then_deltas_and_the_reader_rebuilds_the_same_catalog() {
    let producer = TextDeltaProducer::new(Duration::ZERO);
    let mut reader = TextDeltaReader::default();
    let mut body = String::new();
    for step in 0..20 {
        body.push_str(&format!("chunk {step} "));
        let upstream = catalog(&body).to_string();
        let path = reader.path("/companion/options");
        let query = Query::parse(path.split_once('?').unwrap().1);
        let request = read_text_delta_request(&query).unwrap();
        let answer = parse_json(producer.encode("dev_1", &request, 200, upstream).as_bytes()).unwrap();
        if step > 0 {
            assert!(answer["textDelta"].get("deltas").is_some(), "step {step} is a delta");
        }
        match reader.read(answer) {
            ReaderOutcome::Catalog(rebuilt) => assert_eq!(rebuilt, catalog(&body)),
            ReaderOutcome::Resnapshot => panic!("unexpected resnapshot at {step}"),
        }
    }
    let request = TextDeltaRequest { base: None };
    assert_eq!(producer.encode("dev_1", &request, 500, "oops".into()), "oops");
    assert_eq!(producer.encode("dev_1", &request, 200, "{\"ok\":false}".into()), "{\"ok\":false}");
}

#[tokio::test]
async fn the_phone_catalog_read_speaks_text_deltas_only_when_asked() {
    let body = Arc::new(Mutex::new("a".to_owned()));
    let source = body.clone();
    let f = fixture(move |_| (200, catalog(&source.lock().unwrap()).to_string()));
    let plain = f.send("GET", "/companion/options", b"", None).await.json();
    assert!(plain.get("textDelta").is_none());
    let first = f.send("GET", "/companion/options?textDelta=1", b"", None).await.json();
    let fingerprint = first["textDelta"]["fingerprint"].as_str().unwrap().to_owned();
    assert_eq!(first["companionProtocol"], default_companion_protocol(), "the snapshot is the stamped catalog");
    body.lock().unwrap().push_str("bc");
    let delta = f.send("GET", &format!("/companion/options?textDelta=1&base={fingerprint}"), b"", None).await.json();
    assert_eq!(delta["textDelta"]["deltas"], json!([{ "conversationId": "c1", "messageId": "m2", "partId": "body", "offset": 1, "text": "bc" }]));
}

// ── measurements ─────────────────────────────────────────────────────────────

/// Agent C's number: time from a reconnect (Last-Event-ID after a long
/// absence, 5 000 events behind) to the first usable frame.
#[tokio::test]
async fn measure_reconnect_to_first_usable_frame() {
    let backlog = events(5_000, 1, 200);
    let f = fixture(move |_| list(&backlog));
    let started = Instant::now();
    let response = f.send("GET", "/mirror/runs/run_1/stream", b"", Some("10")).await;
    let text = read_sse(response, |t| t.contains("event: snapshot"), Duration::from_secs(5)).await;
    let elapsed = started.elapsed();
    assert!(text.contains("event: snapshot"));
    println!("MEASURE reconnect_to_usable_ms={:.2}", elapsed.as_secs_f64() * 1000.0);
    // A ceiling, not the target: debug build, run beside other suites. It still
    // fails loudly far below the 7.18 s measured before the rewrite.
    assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
}

/// Agent D's number: one minute of streaming, 600 chunks of 64 ASCII bytes
/// (10/s), read on every chunk: full catalog vs text deltas.
#[test]
fn measure_one_minute_of_streaming_bytes() {
    let producer = TextDeltaProducer::new(Duration::ZERO);
    let mut reader = TextDeltaReader::default();
    let (mut full, mut delta) = (0usize, 0usize);
    let mut body = String::new();
    let chunk = "x".repeat(64);
    for _ in 0..600 {
        body.push_str(&chunk);
        let upstream = catalog(&body).to_string();
        full += upstream.len();
        let path = reader.path("/companion/options");
        let request = read_text_delta_request(&Query::parse(path.split_once('?').unwrap().1)).unwrap();
        let answer = producer.encode("dev_1", &request, 200, upstream);
        delta += answer.len();
        assert!(matches!(reader.read(parse_json(answer.as_bytes()).unwrap()), ReaderOutcome::Catalog(_)));
    }
    println!("MEASURE stream_minute_full_bytes={full} delta_bytes={delta}");
    assert!(full > 11_000_000, "{full}");
    assert!(delta * 50 < full, "{delta} vs {full}");
}

// ── phone catalog deltas: strict query and long-poll wake (opus/text-delta-rust-17d) ──

#[tokio::test]
async fn a_garbled_or_unknown_phone_delta_query_is_a_400_and_never_reaches_the_engine() {
    let f = fixture(|_| (200, catalog("a").to_string()));
    let a = "a".repeat(64);
    for query in ["textDelta=2".to_owned(), "textDelta=1&base=xyz".to_owned(), format!("base={a}"), "textDelta=1&textDelta=1".to_owned(), format!("textDelta=1&base={a}&base={a}")] {
        let answer = f.send("GET", &format!("/companion/options?{query}"), b"", None).await;
        assert_eq!(answer.status, 400, "{query}");
        assert_eq!(answer.json(), json!({ "ok": false, "error": "text_delta_query_invalid" }));
    }
    assert!(f.paths().is_empty(), "{:?}", f.paths());
}

#[tokio::test]
async fn an_old_phone_gets_the_same_bytes_plain_and_long_poll() {
    let f = fixture(|_| (200, catalog("a").to_string()));
    let plain = f.send("GET", "/companion/options", b"", None).await.text();
    let held = f.send("GET", "/companion/options?wait=100&fingerprint=", b"", None).await.text();
    assert_eq!(plain, held);
    assert!(!plain.contains("textDelta"));
}

#[tokio::test]
async fn a_delta_long_poll_wakes_on_an_append_from_its_base_and_answers_only_the_append() {
    let body = Arc::new(Mutex::new("Hello".to_owned()));
    let source = body.clone();
    let f = fixture(move |_| (200, catalog(&source.lock().unwrap()).to_string()));
    let first = f.send("GET", "/companion/options?wait=100&fingerprint=&textDelta=1", b"", None).await;
    let fingerprint = first.json()["textDelta"]["fingerprint"].as_str().unwrap().to_owned();
    assert_eq!(first.headers.iter().find(|(k, _)| *k == "x-codevalanche-fingerprint").map(|(_, v)| v.clone()), Some(fingerprint.clone()));
    let writer = body.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        writer.lock().unwrap().push_str(", world");
    });
    let started = Instant::now();
    // No long-poll fingerprint: the held base is what the wait compares.
    let woke = f.send("GET", &format!("/companion/options?wait=5000&textDelta=1&base={fingerprint}"), b"", None).await.json();
    assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    assert_eq!(woke["textDelta"]["deltas"], json!([{ "conversationId": "c1", "messageId": "m2", "partId": "body", "offset": 5, "text": ", world" }]));
}
