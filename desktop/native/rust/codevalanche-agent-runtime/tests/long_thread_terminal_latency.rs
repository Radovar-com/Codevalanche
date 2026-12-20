//! 1.1.85.4 (fir lung): on a long Task thread the delay between the run's
//! durable terminal event and the Send stream's `final_response` grew with the
//! number of runs already in the thread.
//! This regression test runs N
//! Sends in ONE conversation over the real Send stream, the real FN4 transcript
//! store and the real workspace Undo history, and measures, per run:
//!   actor done -> final_response (the answer's post-provider tail), and
//!   run.finished appended -> final_response.
//! The last runs of a long thread must stay within 2x of a short thread.
#![allow(dead_code)]
include!("support/run_runtime.rs");

use codevalanche_agent_runtime::{
    http::{
        runs::{execution::RunStreamAnswer, service::RunsService},
        AgentRequest, RequestLease,
    },
    sse::native::{ObservationIdentity, StreamRead},
    workspace::BodyState,
};
use codevalanche_conversations::{
    messages::{self, NativeSettlement, RuntimeMessageEvidence},
    Context,
};
use std::{
    path::Path,
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};

const RUNS: &str = "/api/codevalanche-desktop/agent/runs";
const NOW: &str = "2026-12-18T08:00:00.000Z";

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
impl ObservationIdentity for Lease {
    fn revoked(&self) -> bool {
        false
    }
}

/// Per run: when the actor reported done, and when the answer row was written
/// and when the run's terminal event was about to be appended.
#[derive(Default)]
struct Marks {
    actor_done: Option<Instant>,
    terminal: Option<Instant>,
    transcript: Option<Instant>,
}
static MARKS: Mutex<Option<Marks>> = Mutex::new(None);
fn mark(f: impl FnOnce(&mut Marks)) {
    let mut marks = MARKS.lock().unwrap();
    f(marks.get_or_insert_with(Marks::default));
}

struct RunHost(Arc<Owners>);
impl NativeRunHost for RunHost {
    fn lock_admission(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.0.lock_admission(ctx, scope)
    }
    fn reserve(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        let mut binding = self.0.reserve(ctx, request)?.binding();
        binding["runId"] = json!(request.requested_run_id.as_ref().unwrap_or(&request.run_id));
        Ok(Arc::new(Reservation { binding }))
    }
    fn recover(&self, _: &AgentContext, _: &RunScope, binding: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        Ok(Arc::new(Reservation { binding: binding.clone() }))
    }
    fn retained_handoff(
        &self,
        ctx: &AgentContext,
        from: &dyn RunReservation,
        to: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>> {
        self.0.retained_handoff(ctx, from, to)
    }
}

/// The production adapter's evidence (`agents_owners_transcript.rs`).
struct WriteEvidence<'a>(&'a TranscriptWrite);
impl RuntimeMessageEvidence for WriteEvidence<'_> {
    fn recovery_only_if_missing(&self) -> bool {
        self.0.metadata["recoveredReplyOnlyIfMissing"] == true
    }
    fn committed_send_admission_key(&self) -> Option<&str> {
        if self.0.metadata["committedSendPrompt"] == true {
            self.0.metadata["sendAdmissionKey"].as_str()
        } else {
            None
        }
    }
    fn run_status(&self, _: &str, run_id: &str) -> codevalanche_conversations::Result<Option<String>> {
        Ok((run_id == self.0.run_id && self.0.metadata["status"] == "failed").then(|| "failed".to_owned()))
    }
    fn terminal_settlement(&self, _: &str, _: &str, _: &str) -> codevalanche_conversations::Result<Option<NativeSettlement>> {
        Ok(None)
    }
}

/// FN4's runtime append, as the desktop owner does it.
struct Transcript(Arc<Owners>);
impl ConversationOwner for Transcript {
    fn archive_deletions(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        self.0.archive_deletions(ctx, scope)
    }
    fn resolve(&self, ctx: &AgentContext, w: &str, c: Option<&str>, k: Option<&str>) -> AgentResult<RunScope> {
        self.0.resolve(ctx, w, c, k)
    }
    fn read_scope(&self, ctx: &AgentContext, w: &str, c: Option<&str>, k: Option<&str>) -> AgentResult<RunScope> {
        self.0.read_scope(ctx, w, c, k)
    }
    fn persist(&self, ctx: &AgentContext, write: &TranscriptWrite) -> AgentResult<()> {
        if write.role == "assistant" {
            mark(|m| m.transcript = Some(Instant::now()));
        }
        let mut projects = ctx.projects.clone();
        if projects.now.is_empty() {
            projects.now = ctx.now.clone();
        }
        let context = Context::new(projects);
        let model = write.metadata["modelId"].as_str().unwrap_or("codevalanche-desktop-agent");
        let row = json!({
            "id":write.message_id, "runId":write.run_id, "conversationId":write.scope.conversation_id,
            "role":write.role, "body":write.text, "title":if write.role == "assistant" { model } else { "Prompt" },
            "createdAt":write.created_at, "modelId":model,
        });
        let row = serde_json::from_value(row).unwrap();
        messages::append_runtime(&context, &write.scope.workspace_id, &write.scope.conversation_id, &[row], &WriteEvidence(write))
            .unwrap_or_else(|error| panic!("transcript write for {}: {error:?}", write.message_id));
        Ok(())
    }
}

/// Every turn edits one file, so its Undo group lands in the workspace history
/// (with the file's previous content), as a real coding turn's does.
struct EditingArtifacts;
impl NativeRunArtifacts for EditingArtifacts {
    /// Asked once, right before the run's terminal event is appended.
    fn undo_blocked_by_overlap(&self, _: &str) -> bool {
        mark(|m| m.terminal = Some(Instant::now()));
        false
    }
    fn observe_retained_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Option<Value>> {
        Ok(None)
    }
    fn close_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Value> {
        Ok(json!({"fixture":"write-safety-closed"}))
    }
    fn read_diff(&self, _: &AgentContext, _: &RunScope, run_id: &str) -> AgentResult<Value> {
        Ok(json!({"artifactId":format!("diff-{run_id}"),"format":"unified_diff","content":format!("--- a/notes.md\n+++ b/notes.md\n@@ -1 +1 @@\n-old\n+{run_id}\n")}))
    }
    fn read_mutation_evidence(&self, _: &AgentContext, _: &RunScope, run_id: &str, _: &Value) -> AgentResult<MutationEvidence> {
        Ok(MutationEvidence {
            undo_preimage: Some(json!({
                "files":[{"path":"notes.md","previousContent":"x".repeat(4096),"contentSha256":format!("{:0>64}", run_id.len())}],
                "unrecoverablePaths":[],
            })),
            workspace_mutation_audit: None,
        })
    }
}

struct Plan;
impl ActorPlanOwner for Plan {
    fn prepare(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, request: &NativeToolRequest) -> AgentResult<NativeActorPlan> {
        Ok(NativeActorPlan::Acp(codevalanche_agent_runtime::actors::acp::AcpRun {
            helper: "unused-fixture-helper".into(),
            args: vec![],
            initialize: Value::Null,
            session: Value::Null,
            prompt: json!({"runId":request.run_id}),
        }))
    }
    fn observe_result(&self, _: &AgentContext, _: &RunScope, _: &NativeToolRequest, _: &dyn ModelReservation, _: &ActorResult) -> AgentResult<()> {
        Ok(())
    }
}

/// A short answered turn: some streamed output, then done.
struct AnsweringActor(Arc<Mutex<Option<std::sync::mpsc::Sender<String>>>>);
impl ActorFactory for AnsweringActor {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        let NativeActorPlan::Acp(plan) = plan else { panic!("expected the fixture plan") };
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let stop_probe = self.0.lock().unwrap().take();
        std::thread::spawn(move || {
            let run = plan.prompt["runId"].as_str().unwrap().to_owned();
            resources.sink.turn_input_written();
            resources.sink.turn_input_accepted(&["fixture-session", &run]).unwrap();
            for chunk in 0..8 {
                resources.sink.commit(json!({"type":"stdout","content":{
                    "format":"codevalanche.assistant_delta.v1","text":format!("Answer part {chunk} of a long thread. ")
                }})).unwrap();
            }
            if let Some(started) = stop_probe {
                started.send(run).unwrap();
                let deadline = Instant::now() + Duration::from_secs(10);
                while !inbox.stop_requested() {
                    assert!(Instant::now() < deadline, "the running actor did not receive Stop");
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
            mark(|m| m.actor_done = Some(Instant::now()));
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

struct Thread {
    stop_probe: Arc<Mutex<Option<std::sync::mpsc::Sender<String>>>>,
    _temp: tempfile::TempDir,
    ctx: AgentContext,
    workspace: String,
    conversation: String,
    root: String,
    runtime: Arc<NativeRuntime>,
}
impl Thread {
    fn new() -> Self {
        let stop_probe = Arc::new(Mutex::new(None));
        let sandbox = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
        let temp = tempfile::tempdir_in(sandbox).unwrap();
        let projects = codevalanche_projects::ProjectsContext {
            storage_root: temp.path().join("projects"),
            home_dir: temp.path().join("home"),
            profile_dir: temp.path().join("profile"),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: NOW.into(),
            authorization: None,
        };
        let workspace = codevalanche_projects::registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"Long thread"})).unwrap();
        let workspace_id = workspace["workspace"]["id"].as_str().unwrap().to_owned();
        let conversation = codevalanche_conversations::conversations::create(&Context::new(projects.clone()), &workspace_id, &json!({"title":"Long thread"})).unwrap();
        let root: String = workspace["workspace"]["rootDir"].as_str().unwrap().into();
        let owners = Arc::new(Owners { log: Default::default(), root: Path::new(&root).into() });
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "fixture-user".into(),
            external_key: None,
            created_at: NOW.into(),
        })
        .unwrap();
        let runtime = NativeRuntime::new(
            store,
            RuntimeServices {
                ai: owners.clone(),
                host: Arc::new(RunHost(owners.clone())),
                conversations: Arc::new(Transcript(owners.clone())),
                queue: owners.clone(),
                plans: Arc::new(Plan),
                actors: Arc::new(AnsweringActor(stop_probe.clone())),
                receipts: receipts::shared(temp.path(), receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap()).unwrap(),
                effects: owners.clone(),
                artifacts: Arc::new(EditingArtifacts),
                quota: Arc::new(quota::QuotaService::new(owners.clone())),
                materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(owners)),
            },
            Arc::new(RealClock),
        );
        Self {
            ctx: AgentContext { projects, request_id: "fixture".into(), now: NOW.into() },
            workspace: workspace_id,
            conversation: conversation["id"].as_str().unwrap().into(),
            root,
            runtime,
            _temp: temp,
            stop_probe,
        }
    }

    fn body(&self, key: &str) -> Value {
        let permission = json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}});
        let choice = json!({"connectionId":"fixture","driverId":"codex","modelId":"fixture-model","harnessId":"codex"});
        let prompt = format!("Turn {key}: keep going with the long task.");
        json!({
            "id":key, "incidentId":key, "admissionKey":key,
            "acceptedPrompt":prompt, "goal":prompt, "nativePermission":permission,
            "send":{"voiceTurn":false,"capabilityId":"external_agent.run","providerId":"external-agent",
                "toolInput":{"workspaceRoot":self.root,"prompt":prompt,"displayPrompt":prompt,"nativePermission":permission,
                    "selectedModelId":"codex:fixture-model","modelChoice":choice,"submittedAt":NOW}},
            "workspace":{"id":self.workspace,"rootRef":format!("local:{}",self.root),"conversationId":self.conversation},
            "engine":{"selectedModelId":"codex:fixture-model","source":"manual","modelChoice":choice},
        })
    }

    /// One Send to its `final_response`. Returns (actor done -> final,
    /// transcript entered -> final), both in seconds.
    fn send(&self, n: usize) -> (f64, f64) {
        *MARKS.lock().unwrap() = None;
        let mut ctx = self.ctx.clone();
        ctx.now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        ctx.projects.now = ctx.now.clone();
        let key = format!("long-thread-{n:04}");
        let answer = RunsService::new(self.runtime.clone()).dispatch_send_stream(
            &ctx,
            &AgentRequest {
                method: "POST".into(), path: RUNS.into(), query: Default::default(), query_pairs: vec![],
                headers: [("accept".into(), "text/event-stream".into()), ("content-type".into(), "application/json".into())].into_iter().collect(),
                cancelled: Arc::new(AtomicBool::new(false)),
                body: BodyState::Json(self.body(&key)),
            },
            &Lease, Arc::new(Lease), |_, _, _| {},
        );
        let mut stream = match answer {
            RunStreamAnswer::Stream { stream, .. } => stream,
            RunStreamAnswer::Refused(response) => panic!("Send {key} refused: {} {}", response.status, String::from_utf8_lossy(&response.body)),
        };
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            assert!(Instant::now() < deadline, "Send {key}: no final_response");
            match stream.recv_timeout(Duration::from_secs(30)).unwrap() {
                StreamRead::Frame(frame) => {
                    let frame = String::from_utf8_lossy(&frame);
                    if frame.starts_with("event: error") {
                        panic!("Send {key}: {frame}");
                    }
                    if frame.starts_with("event: final_response") {
                        let at = Instant::now();
                        assert!(frame.contains("\"ok\":true"), "Send {key}: {frame}");
                        let marks = MARKS.lock().unwrap();
                        let marks = marks.as_ref().expect("the actor ran");
                        let done = at.duration_since(marks.actor_done.unwrap()).as_secs_f64();
                        let durable = at.duration_since(marks.terminal.unwrap()).as_secs_f64();
                        let _ = marks.transcript.unwrap();
                        return (done, durable);
                    }
                }
                StreamRead::Pending => {}
                StreamRead::Closed => panic!("Send {key}: stream closed without final_response"),
            }
        }
    }
}

fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(|a, b| a.partial_cmp(b).unwrap());
    values[values.len() / 2]
}

/// Runs `total` Sends in one thread; returns the median tail of the first
/// `window` runs and of the last `window` runs.
fn thread_of(total: usize, window: usize) -> ((f64, f64), (f64, f64)) {
    let thread = Thread::new();
    let mut samples = Vec::with_capacity(total);
    for n in 0..total {
        let sample = thread.send(n);
        if n % 25 == 0 || n + 1 == total {
            eprintln!("run {n:4}: actor-done->final {:.4}s  run.finished->final {:.4}s", sample.0, sample.1);
        }
        samples.push(sample);
    }
    // Exercise Stop on the same long conversation, outside the timed samples.
    // Wait for the actor to have written output before cancelling.
    let (started, running) = std::sync::mpsc::channel();
    *thread.stop_probe.lock().unwrap() = Some(started);
    let svc = RunsService::new(thread.runtime.clone());
    let request = |path, body| AgentRequest {
        method: "POST".into(), path, query: Default::default(), query_pairs: vec![],
        headers: [("accept".into(), "text/event-stream".into()), ("content-type".into(), "application/json".into())].into_iter().collect(),
        cancelled: Arc::new(AtomicBool::new(false)), body: BodyState::Json(body),
    };
    let mut ctx = thread.ctx.clone();
    ctx.now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    ctx.projects.now = ctx.now.clone();
    let live = svc.dispatch_send_stream(&ctx, &request(RUNS.into(), thread.body("long-thread-interrupt")),
        &Lease, Arc::new(Lease), |_, _, _| {});
    assert!(matches!(live, RunStreamAnswer::Stream { .. }));
    let run = running.recv_timeout(Duration::from_secs(15)).expect("an active response");
    let cancel = request(format!("{RUNS}/{run}/cancel"), json!({"reason":"user"}));
    let response = svc.dispatch(&ctx, &cancel, &Lease).unwrap();
    let receipt: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(response.status, 200, "{receipt}");
    assert_eq!(receipt["state"]["status"], "cancelled", "{receipt}");
    drop(live);
    thread.send(total + 1);
    eprintln!("Stopped after {total} completed turns and received the next final response");
    let first = &samples[..window];
    let last = &samples[total - window..];
    let pick = |rows: &[(f64, f64)]| (median(rows.iter().map(|r| r.0).collect()), median(rows.iter().map(|r| r.1).collect()));
    (pick(first), pick(last))
}

#[test]
#[ignore = "benchmark, ~5 min in a debug build: run with --ignored"]
fn a_long_thread_answers_as_fast_as_a_short_one() {
    let total: usize = std::env::var("LONG_THREAD_RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(300);
    let window = 10;
    let (early, late) = thread_of(total, window);
    eprintln!(
        "LONG-THREAD {total} runs: first {window} median actor-done->final {:.4}s run.finished->final {:.4}s; last {window} median {:.4}s / {:.4}s",
        early.0, early.1, late.0, late.1
    );
    // A floor keeps scheduler noise on a fast disk from failing a flat curve.
    let floor = 0.02;
    assert!(
        late.0 <= (2.0 * early.0).max(floor),
        "actor done -> final_response grew with the thread: {:.4}s at runs 0-{window} vs {:.4}s at the last {window} of {total}",
        early.0, late.0
    );
    assert!(
        late.1 <= (2.0 * early.1).max(floor),
        "run.finished -> final_response grew with the thread: {:.4}s vs {:.4}s",
        early.1, late.1
    );
}
