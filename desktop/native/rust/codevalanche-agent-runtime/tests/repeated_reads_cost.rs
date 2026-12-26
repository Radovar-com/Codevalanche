//! What the Studio asks the engine again and again about ONE run while it is
//! active: its steps, its helpers' summaries, and the cursor read of a followed
//! run. The watched run with nothing new must not cost its history; the others
//! still do, and here only their answers are held.
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    http::{
        runs::service::RunsService,
        AgentRequest, RequestLease,
    },
    runtime::NativeRuntime,
    workspace::BodyState,
    AgentContext, AgentResult, JournalConfig, RuntimeStore,
};
use codevalanche_projects::ProjectsContext;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{atomic::AtomicBool, Arc},
};

struct AllocationObserver;
thread_local! {static ALLOCATED:std::cell::Cell<Option<usize>>=const{std::cell::Cell::new(None)};}
fn count_allocation(n: usize) {
    let _ = ALLOCATED.try_with(|c| {
        if let Some(total) = c.get() {
            c.set(Some(total.saturating_add(n)))
        }
    });
}
// SAFETY: System retains all allocation and deallocation ownership. The counter
// only updates a non-allocating thread-local Cell on the measuring thread.
unsafe impl std::alloc::GlobalAlloc for AllocationObserver {
    unsafe fn alloc(&self, l: std::alloc::Layout) -> *mut u8 {
        let p = unsafe { std::alloc::System.alloc(l) };
        count_allocation(l.size());
        p
    }
    unsafe fn alloc_zeroed(&self, l: std::alloc::Layout) -> *mut u8 {
        let p = unsafe { std::alloc::System.alloc_zeroed(l) };
        count_allocation(l.size());
        p
    }
    unsafe fn realloc(&self, p: *mut u8, l: std::alloc::Layout, n: usize) -> *mut u8 {
        let p = unsafe { std::alloc::System.realloc(p, l, n) };
        count_allocation(n);
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: std::alloc::Layout) {
        unsafe { std::alloc::System.dealloc(p, l) }
    }
}
#[global_allocator]
static ALLOCATIONS: AllocationObserver = AllocationObserver;

/// The bytes this thread asked the allocator for while `work` ran.
fn allocated<T>(work: impl FnOnce() -> T) -> (T, usize) {
    ALLOCATED.with(|c| c.set(Some(0)));
    let answer = work();
    (answer, ALLOCATED.with(|c| c.replace(None).unwrap()))
}

const NOW: &str = "2026-10-29T09:00:00.000Z";
struct FixedClock;
impl codevalanche_agent_runtime::RuntimeClock for FixedClock {
    fn now(&self) -> String {
        NOW.into()
    }
    fn unix_ms(&self) -> u64 {
        chrono::DateTime::parse_from_rfc3339(NOW).unwrap().timestamp_millis() as u64
    }
}
struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    root: String,
}
fn fixture() -> Fixture {
    // The two startup jobs are not what this binary measures.
    std::env::set_var(codevalanche_agent_runtime::runtime::startup_reconciliation::ENV, "0");
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
    let path: &Path = temp.path();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: path.join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: NOW.into(),
    })
    .unwrap();
    let runtime = NativeRuntime::new(store, runtime_fixture::fixture_services(path), Arc::new(FixedClock));
    let ctx = AgentContext {
        projects: ProjectsContext {
            storage_root: path.into(),
            profile_dir: path.into(),
            home_dir: path.into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: NOW.into(),
            authorization: None,
        },
        request_id: "request_fixture".into(),
        now: NOW.into(),
    };
    let root = path.to_str().unwrap().to_owned();
    Fixture { _temp: temp, runtime, ctx, root }
}
fn get(service: &RunsService, ctx: &AgentContext, path: &str) -> Vec<u8> {
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let query_pairs: Vec<(String, String)> = query.split('&').filter_map(|pair| pair.split_once('='))
        .map(|(key, value)| (key.into(), value.into())).collect();
    let request = AgentRequest {
        method: "GET".into(),
        path: path.into(),
        query: query_pairs.iter().cloned().collect(),
        query_pairs,
        headers: BTreeMap::new(),
        body: BodyState::Absent,
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    let response = service.dispatch(ctx, &request, &Lease).unwrap();
    assert_eq!(response.status, 200, "{}", String::from_utf8_lossy(&response.body));
    response.body
}

impl Fixture {
    fn start(&self, id: &str) {
        let start = json!({
            "actor": {"id": "fixture-user", "kind": "local_user"},
            "workspace": {"id": "workspace_fixture", "rootRef": format!("local:{}", self.root), "conversationId": id},
            "engine": {"selectedModelId": "opaque", "modelChoice": {"harnessId": "codex"}},
            "permissionSnapshot": []
        });
        self.runtime.store.append(id, "run.started", &start, NOW).unwrap();
        let tool = json!({"toolCallId":"tool_1","capabilityId":"external_agent.run","providerId":"external-agent",
            "input":{"prompt":"x"},"cancelPolicy":"boundary_only"});
        self.runtime.store.append(id, "tool.requested", &tool, NOW).unwrap();
    }
    /// `count` streamed events of the two kinds an active run is made of.
    fn stream(&self, id: &str, count: usize) {
        let items: Vec<(String, Value)> = (0..count)
            .map(|i| {
                if i % 3 == 0 {
                    let content = json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex",
                        "eventType":"item/completed","raw":{"item":{"id":format!("item_{i}"),"type":"commandExecution",
                        "command":"cargo check","status":"completed","exitCode":0,"output":"x".repeat(500)}}});
                    ("evidence.added".into(), json!({"evidenceId":format!("evidence_{i}"),"kind":"stream_json",
                        "toolCallId":"tool_1","capabilityId":"external_agent.run","providerId":"external-agent",
                        "content":content.to_string()}))
                } else {
                    let chunk = json!({"format":"codevalanche.assistant_delta.v1","text":"a streamed fragment of an answer, some words long"});
                    ("tool.stdout".into(), json!({"toolCallId":"tool_1","capabilityId":"external_agent.run",
                        "providerId":"external-agent","chunk":chunk.to_string()}))
                }
            })
            .collect();
        for group in items.chunks(64) {
            let (committed, failure) = self.runtime.store.append_many(id, group, NOW);
            assert!(failure.is_none(), "{failure:?}");
            assert_eq!(committed.len(), group.len());
        }
    }
}

const RUN: &str = "run_active";

/// A run with a live worker elsewhere, so a read never settles it.
fn active(history: usize) -> (Fixture, RunsService) {
    let f = fixture();
    f.start(RUN);
    f.stream(RUN, history - 2);
    codevalanche_agent_durable_writer::worker_leases::WorkerLeases::current(f.runtime.store.journal_root())
        .unwrap()
        .claim(RUN, "fixture-worker", "fixture-runtime", NOW)
        .unwrap();
    let service = RunsService::new(f.runtime.clone());
    (f, service)
}
/// The repeated questions, as the page sends them at cursor `head`.
fn questions(head: usize) -> [(&'static str, String); 8] {
    let run = format!("/api/codevalanche-desktop/agent/runs/{RUN}");
    let page = "pageVersion=1&pageSize=128";
    [
        ("steps", format!("{run}/steps")),
        ("helper_summaries", format!("{run}/steps?subagents=summary")),
        // The watched run, holding the state at this cursor.
        ("watch_unchanged", format!("{run}/events?afterSeq={head}&{page}&projection=control")),
        ("watch_one_event", format!("{run}/events?afterSeq={}&{page}&projection=control", head - 1)),
        // The followed Send, which asks for the state every time.
        ("follow_unchanged", format!("{run}/events?afterSeq={head}&{page}")),
        ("follow_one_event", format!("{run}/events?afterSeq={}&{page}", head - 1)),
        ("cursor_unpaged", format!("{run}/events?afterSeq={head}")),
        // A followed run no Send stream started.
        ("follow_whole", format!("{run}/events")),
    ]
}

#[test]
fn a_watched_run_with_nothing_new_costs_no_history() {
    let cost = |history: usize| {
        let (f, service) = active(history);
        let (_, path) = questions(history).into_iter().find(|(name, _)| *name == "watch_unchanged").unwrap();
        get(&service, &f.ctx, &path);
        allocated(|| get(&service, &f.ctx, &path)).1
    };
    let (short, long) = (cost(60), cost(6_000));
    println!("watch_unchanged bytes: 60 events {short}, 6000 events {long}");
    assert!(long <= short * 2 + 64 * 1024, "the history was copied: {short} -> {long} bytes");
}

/// Answers of every question while a run grows event by event and then ends.
/// `REPEATED_ANSWERS_OUT` keeps them, to compare two builds byte for byte.
#[test]
fn every_repeated_question_is_answered_at_every_event() {
    let (f, service) = active(8);
    let mut answers = String::new();
    let mut ask = |head: usize| {
        for (name, path) in questions(head) {
            let body = String::from_utf8(get(&service, &f.ctx, &path)).unwrap();
            let read: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(read["ok"], true, "{name} at {head}: {body}");
            if name == "watch_unchanged" {
                assert_eq!(read["control"]["revision"], json!({"eventCount": head, "lastSeq": head}));
            }
            if matches!(name, "watch_one_event" | "follow_one_event") {
                assert_eq!(read["page"]["events"].as_array().unwrap().len(), 1);
                assert!(read["state"].is_object());
            }
            answers.push_str(&body.replace(&f.root.replace('\\', "\\\\"), "<root>"));
            answers.push('\n');
        }
    };
    for head in 8..40 {
        ask(head);
        f.stream(RUN, 1);
    }
    let end = |kind: &str, payload: Value| f.runtime.store.append(RUN, kind, &payload, NOW).unwrap();
    end("tool.resolved", json!({"toolCallId":"tool_1","capabilityId":"external_agent.run",
        "providerId":"external-agent","output":{"assistantMessage":"done"}}));
    ask(41);
    end("run.finished", json!({"reason":"completed"}));
    ask(42);
    if let Some(path) = std::env::var_os("REPEATED_ANSWERS_OUT") {
        std::fs::write(path, answers).unwrap();
    }
}

/// A run that fails, is cancelled or waits for the person. At every event the
/// watched reader at the head is told what the read that still walks the history
/// tells, and the reader one event behind gets that event with its state at once.
#[test]
fn a_failed_a_cancelled_and_a_waiting_run_are_answered_as_from_their_history() {
    let tool = |more: Value| {
        let mut payload = json!({"toolCallId":"tool_1","capabilityId":"external_agent.run","providerId":"external-agent"});
        for (key, value) in more.as_object().unwrap() {
            payload[key.as_str()] = value.clone();
        }
        payload
    };
    let ended = || tool(json!({"error":{"code":"external_agent_failed","message":"fixture"}}));
    let cases: [(&str, Value, bool, Vec<(&str, Value)>); 3] = [
        ("failed", json!("failed"), true, vec![("tool.failed", ended()), ("run.failed", json!({"reason":"fixture"}))]),
        (
            "cancelled",
            json!("stopped"),
            true,
            vec![
                ("run.cancel.requested", json!({"reason":"user"})),
                ("tool.failed", ended()),
                ("run.cancelled", json!({"reason":"user"})),
            ],
        ),
        (
            "waiting_approval",
            Value::Null,
            false,
            vec![("approval.requested", tool(json!({"approvalId":"approval_1","scope":"terminal.exec","boundary":"run",
                "nativeRequest":{"harnessId":"codex","method":"item/commandExecution/requestApproval","title":"Run command","commandPreview":"read project"}})))],
        ),
    ];
    for (status, outcome, terminal, events) in cases {
        let (f, service) = active(8);
        let ask = |after: usize, page: &str| -> Value {
            let path = format!("/api/codevalanche-desktop/agent/runs/{RUN}/events?afterSeq={after}{page}&projection=control");
            serde_json::from_slice(&get(&service, &f.ctx, &path)).unwrap()
        };
        let page = "&pageVersion=1&pageSize=128";
        let mut head = 8;
        for (kind, payload) in &events {
            f.runtime.store.append(RUN, kind, payload, NOW).unwrap();
            head += 1;
            let (watched, history, behind) = (ask(head, page), ask(head, ""), ask(head - 1, page));
            assert_eq!(watched["ok"], true, "{status} after {kind}: {watched}");
            assert_eq!(watched["page"]["events"], json!([]), "{status} after {kind}");
            assert_eq!(watched["page"]["complete"], true, "{status} after {kind}");
            assert_eq!(watched["page"]["headSeq"], json!(head), "{status} after {kind}");
            assert!(watched["control"].is_object() && watched.get("state").is_none(), "{status} after {kind}: {watched}");
            assert_eq!(watched["control"], history["control"], "{status} after {kind}");
            assert_eq!(watched.get("nativeTerminalOutcome"), history.get("nativeTerminalOutcome"), "{status} after {kind}");
            let seen = behind["page"]["events"].as_array().unwrap();
            assert_eq!(seen.len(), 1, "{status} after {kind}");
            assert_eq!(seen[0]["kind"], json!(kind), "{status}");
            assert_eq!(behind["state"]["status"], watched["control"]["status"], "{status} after {kind}");
            assert_eq!(behind.get("nativeTerminalOutcome"), watched.get("nativeTerminalOutcome"), "{status} after {kind}");
        }
        let last = ask(head, page);
        assert_eq!(last["control"]["status"], json!(status));
        assert_eq!(last["control"]["terminal"], json!(terminal), "{status}");
        assert_eq!(last["nativeTerminalOutcome"], outcome, "{status}");
        let waiting = if terminal { json!([]) } else { json!(["approval_1"]) };
        assert_eq!(last["control"]["pending"]["approvalIds"], waiting, "{status}");
    }
}
