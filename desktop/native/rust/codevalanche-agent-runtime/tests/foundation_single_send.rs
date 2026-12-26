#![allow(dead_code)]
include!("support/run_runtime.rs");

use codevalanche_agent_runtime::{
    http::{
        runs::{
            execution::{ExecutionStream, RunStreamAnswer},
            service::RunsService,
        },
        AgentRequest, RequestLease,
    },
    sse::native::{ObservationIdentity, StreamRead},
    workspace::BodyState,
};
use codevalanche_conversations::{attachments, messages, Context};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};

const RUNS: &str = "/api/codevalanche-desktop/agent/runs";
const DISPLAY: &str = "Inspect the sample.";
const PROMPT: &str = "Inspect the sample.\nReport only what you observe.";
const NOW: &str = "2026-11-19T08:00:00.000Z";
const BATCH: &str = "cab_single_send";
const FILES: [(&str, &str); 2] = [
    ("sample.txt", "Synthetic sample.\n"),
    ("notes.txt", "Synthetic notes.\n"),
];

fn permission() -> Value {
    json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}})
}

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

struct RunHost(Arc<Owners>);
impl NativeRunHost for RunHost {
    fn lock_admission(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.0.lock_admission(ctx, scope)
    }

    fn reserve(
        &self,
        ctx: &AgentContext,
        request: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        let mut binding = self.0.reserve(ctx, request)?.binding();
        binding["runId"] = json!(request.requested_run_id.as_ref().unwrap_or(&request.run_id));
        Ok(Arc::new(Reservation { binding }))
    }

    fn recover(
        &self,
        _: &AgentContext,
        _: &RunScope,
        binding: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        Ok(Arc::new(Reservation {
            binding: binding.clone(),
        }))
    }

    fn retained_handoff(
        &self,
        ctx: &AgentContext,
        from: &dyn RunReservation,
        to: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>>
    {
        self.0.retained_handoff(ctx, from, to)
    }
}

struct Transcript(Arc<Owners>);
impl ConversationOwner for Transcript {
    fn archive_deletions(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
    ) -> AgentResult<Vec<ArchiveDeletion>> {
        self.0.archive_deletions(ctx, scope)
    }

    fn resolve(
        &self,
        ctx: &AgentContext,
        workspace: &str,
        conversation: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.0.resolve(ctx, workspace, conversation, key)
    }

    fn read_scope(
        &self,
        ctx: &AgentContext,
        workspace: &str,
        conversation: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.0.read_scope(ctx, workspace, conversation, key)
    }

    fn persist(&self, ctx: &AgentContext, write: &TranscriptWrite) -> AgentResult<()> {
        let context = Context::new(ctx.projects.clone());
        let mut row = json!({
            "id":write.message_id, "runId":write.run_id, "conversationId":write.scope.conversation_id,
            "role":write.role, "body":write.text, "title":"Fixture", "createdAt":write.created_at,
            "modelId":"fixture-model",
        });
        if let Some(request) = write.metadata.get("attachmentRequest") {
            let mut request = request.clone();
            request["runId"] = json!(write.run_id);
            row["attachments"] = json!(attachments::summaries_for_run(
                &context,
                &write.scope.workspace_id,
                &request,
            )?);
        }
        let row = serde_json::from_value(row).unwrap();
        messages::append(
            &context,
            &write.scope.workspace_id,
            &write.scope.conversation_id,
            &[row],
            messages::AppendAuthority::Runtime,
        )
        .unwrap_or_else(|error| {
            panic!(
                "fixture transcript write for {}: {error:?}",
                write.message_id
            )
        });
        Ok(())
    }
}

// Carries exactly what the runtime gave to the planner into the fake actor.
struct ProviderPlan;
impl ActorPlanOwner for ProviderPlan {
    fn prepare(
        &self,
        _: &AgentContext,
        scope: &RunScope,
        _: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        let identity = accepted_material::normalize_identity(&request.input)?;
        let files = request
            .accepted_material
            .as_ref()
            .expect("the runtime prepared the Send attachments")
            .materialize(
                &request.run_id,
                &scope.workspace_root,
                &identity.batch_id,
                &identity.ids,
            )?;
        let paths = files
            .into_iter()
            .map(|file| file.absolute_path)
            .collect::<Vec<_>>();
        Ok(NativeActorPlan::Acp(
            codevalanche_agent_runtime::actors::acp::AcpRun {
                helper: "unused-fixture-helper".into(),
                args: vec![],
                initialize: Value::Null,
                session: Value::Null,
                prompt: json!({
                    "runId":request.run_id, "prompt":request.input["prompt"],
                    "nativePermission":request.input["nativePermission"],
                    "attachmentBatchId":request.input["attachmentBatchId"],
                    "attachmentIds":request.input["attachmentIds"],
                    "attachmentPaths":paths,
                }),
            },
        ))
    }

    fn observe_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        _: &ActorResult,
    ) -> AgentResult<()> {
        Ok(())
    }
}

struct RecordingActor(PathBuf);
fn record(ledger: &Path, event: Value) {
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(ledger)
        .unwrap();
    file.write_all(format!("{event}\n").as_bytes()).unwrap();
    file.sync_data().unwrap();
}

/// The test whose child copy plays the recording actor: `RecordingActor`
/// re-runs this test binary with only this test and `F6_ACTOR_LEDGER` set.
const ACTOR_HOST_TEST: &str = "one_send_preserves_the_execution_prompt_and_native_permission";

/// The actor's side of the Send fixture, run in that child process.
fn recording_actor_process() {
    let ledger = PathBuf::from(std::env::var_os("F6_ACTOR_LEDGER").unwrap());
    let mut payload: Value = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    let paths: Vec<PathBuf> = serde_json::from_value(
        payload
            .as_object_mut()
            .unwrap()
            .remove("attachmentPaths")
            .unwrap(),
    )
    .unwrap();
    payload["attachmentContents"] = json!(paths
        .iter()
        .map(|path| std::fs::read_to_string(path).unwrap())
        .collect::<Vec<_>>());
    record(&ledger, json!({"kind":"received","payload":payload}));
}

impl ActorFactory for RecordingActor {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        let NativeActorPlan::Acp(plan) = plan else {
            panic!("expected the recording plan")
        };
        let mut child = Command::new(std::env::current_exe()?)
            .args(["--exact", ACTOR_HOST_TEST])
            .env("F6_ACTOR_LEDGER", &self.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        record(
            &self.0,
            json!({"kind":"start","runId":plan.prompt["runId"]}),
        );
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        // A run launched while the hold file exists keeps working until it is removed.
        let hold = self.0.with_extension("hold");
        let held = hold.exists();
        std::thread::spawn(move || {
            serde_json::to_writer(child.stdin.take().unwrap(), &plan.prompt).unwrap();
            resources.sink.turn_input_written();
            let output = child.wait_with_output().unwrap();
            assert!(
                output.status.success(),
                "recording actor failed: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            let deadline = Instant::now() + Duration::from_secs(20);
            while held && hold.exists() && !inbox.stop_requested() && Instant::now() < deadline {
                std::thread::park_timeout(Duration::from_millis(10));
            }
            if inbox.stop_requested() {
                done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
                return;
            }
            resources
                .sink
                .turn_input_accepted(&["fixture-session", plan.prompt["runId"].as_str().unwrap()])
                .unwrap();
            resources
                .sink
                .commit(json!({"type":"stdout","content":{
                    "format":"codevalanche.assistant_delta.v1","text":"Fixture answer"
                }}))
                .unwrap();
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

fn later(time: &str, milliseconds: i64) -> String {
    (chrono::DateTime::parse_from_rfc3339(time).unwrap().to_utc() + chrono::Duration::milliseconds(milliseconds))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

struct Bank {
    temp: tempfile::TempDir,
    ctx: AgentContext,
    workspace: String,
    conversation: String,
    root: String,
    attachment_ids: Vec<String>,
    /// Requests are handled at the engine's real time (the message itself was
    /// still typed at `NOW`, like a message queued while an earlier turn worked).
    live_clock: AtomicBool,
}
impl Bank {
    fn new() -> Self {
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
        let workspace = codevalanche_projects::registry::handle(
            &projects,
            "POST",
            None,
            &Default::default(),
            &json!({"name":"F6 fixture"}),
        )
        .unwrap();
        let workspace_id = workspace["workspace"]["id"].as_str().unwrap().to_owned();
        let conversation = codevalanche_conversations::conversations::create(
            &Context::new(projects.clone()),
            &workspace_id,
            &json!({"title":"F6 fixture conversation"}),
        )
        .unwrap();
        let attachment_ids = FILES.iter().map(|(name, content)| {
            let uploaded = attachments::upload(
                &Context::new(projects.clone()),
                &workspace_id,
                &json!({
                    "batchId":BATCH, "fileName":name, "mimeType":"text/plain",
                    "contentBase64":base64::Engine::encode(&base64::engine::general_purpose::STANDARD, content),
                }),
            ).unwrap();
            uploaded["id"].as_str().unwrap().to_owned()
        }).collect();
        Self {
            temp,
            ctx: AgentContext {
                projects,
                request_id: "fixture".into(),
                now: NOW.into(),
            },
            root: workspace["workspace"]["rootDir"].as_str().unwrap().into(),
            workspace: workspace_id,
            conversation: conversation["id"].as_str().unwrap().into(),
            attachment_ids,
            live_clock: AtomicBool::new(false),
        }
    }

    fn request_context(&self) -> AgentContext {
        let mut ctx = self.ctx.clone();
        if self.live_clock.load(std::sync::atomic::Ordering::SeqCst) {
            ctx.now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            ctx.projects.now = ctx.now.clone();
        }
        ctx
    }

    fn actor_ledger(&self) -> PathBuf {
        self.temp.path().join("actor.jsonl")
    }

    fn open(&self) -> Arc<NativeRuntime> {
        let owners = Arc::new(Owners {
            log: Default::default(),
            root: Path::new(&self.root).into(),
        });
        let store = RuntimeStore::open(JournalConfig {
            root_dir: self.temp.path().join("journal"),
            owner_id: "fixture-user".into(),
            external_key: None,
            created_at: NOW.into(),
        })
        .unwrap();
        NativeRuntime::new(
            store,
            RuntimeServices {
                ai: owners.clone(),
                host: Arc::new(RunHost(owners.clone())),
                conversations: Arc::new(Transcript(owners.clone())),
                queue: owners.clone(),
                plans: Arc::new(ProviderPlan),
                actors: Arc::new(RecordingActor(self.actor_ledger())),
                receipts: receipts::shared(
                    self.temp.path(),
                    receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into())
                        .unwrap(),
                )
                .unwrap(),
                effects: owners.clone(),
                artifacts: owners.clone(),
                quota: Arc::new(quota::QuotaService::new(owners.clone())),
                materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(owners)),
            },
            Arc::new(RealClock),
        )
    }

    fn send(&self, runtime: &Arc<NativeRuntime>, key: &str, transport_id: &str) -> Value {
        receipt(self.open_send(runtime, key, transport_id))
    }

    fn open_send(
        &self,
        runtime: &Arc<NativeRuntime>,
        key: &str,
        transport_id: &str,
    ) -> ExecutionStream {
        self.try_open_send(runtime, key, transport_id, false)
            .unwrap_or_else(|(status, body)| panic!("Send {key} ({transport_id}): {status} {body}"))
    }

    /// A Send whose refusal is returned as (status, body) instead of failing.
    fn try_send(
        &self,
        runtime: &Arc<NativeRuntime>,
        key: &str,
        transport_id: &str,
    ) -> Result<Value, (String, Value)> {
        self.try_open_send(runtime, key, transport_id, false).map(receipt)
    }

    fn send_body(&self, key: &str, voice_turn: bool) -> Value {
        let choice = json!({"connectionId":"fixture","driverId":"codex","modelId":"fixture-model","harnessId":"codex"});
        json!({
            "id":key, "incidentId":key, "admissionKey":key,
            "acceptedPrompt":DISPLAY, "goal":DISPLAY, "nativePermission":permission(),
            "send":{"voiceTurn":voice_turn,"capabilityId":"external_agent.run","providerId":"external-agent",
                "toolInput":{"workspaceRoot":self.root,"prompt":PROMPT,"displayPrompt":DISPLAY,"nativePermission":permission(),
                    "selectedModelId":"codex:fixture-model","modelChoice":choice,
                    "submittedAt":NOW, "attachmentBatchId":BATCH, "attachmentIds":self.attachment_ids}},
            "workspace":{"id":self.workspace,"rootRef":format!("local:{}",self.root),"conversationId":self.conversation},
            "engine":{"selectedModelId":"codex:fixture-model","source":"manual",
                "modelChoice":choice},
        })
    }

    /// The same Send over plain JSON (no event stream): the fallback entry.
    fn send_json(&self, runtime: &Arc<NativeRuntime>, key: &str) -> (u16, Value) {
        let response = RunsService::new(runtime.clone()).dispatch(&self.request_context(), &AgentRequest {
            method: "POST".into(), path: RUNS.into(), query: Default::default(), query_pairs: vec![],
            headers: [("content-type".into(), "application/json".into())].into_iter().collect(),
            cancelled: Arc::new(AtomicBool::new(false)),
            body: BodyState::Json(self.send_body(key, false)),
        }, &Lease).unwrap();
        (response.status, serde_json::from_slice(&response.body).unwrap_or(Value::Null))
    }

    /// The receipt lookup a client makes after it lost a Send's confirmation.
    fn lookup(&self, runtime: &Arc<NativeRuntime>, key: &str) -> Value {
        let response = RunsService::new(runtime.clone()).dispatch(&self.request_context(), &AgentRequest {
            method: "POST".into(), path: "/api/codevalanche-desktop/agent/admissions/receipt".into(),
            query: Default::default(), query_pairs: vec![], headers: Default::default(),
            cancelled: Arc::new(AtomicBool::new(false)),
            body: BodyState::Json(json!({"admissionKey":key,"workspaceRoot":self.root,"conversationId":self.conversation})),
        }, &Lease).unwrap();
        serde_json::from_slice(&response.body).unwrap()
    }

    fn try_open_send(
        &self,
        runtime: &Arc<NativeRuntime>,
        key: &str,
        transport_id: &str,
        voice_turn: bool,
    ) -> Result<ExecutionStream, (String, Value)> {
        let response = RunsService::new(runtime.clone()).dispatch_send_stream(
            &self.request_context(),
            &AgentRequest {
                method: "POST".into(), path: RUNS.into(), query: Default::default(),
                query_pairs: vec![],
                headers: [
                    ("accept".into(), "text/event-stream".into()),
                    ("content-type".into(), "application/json".into()),
                    ("x-fixture-attempt".into(), transport_id.into()),
                ].into_iter().collect(),
                cancelled: Arc::new(AtomicBool::new(false)),
                body: BodyState::Json(self.send_body(key, voice_turn)),
            }, &Lease, Arc::new(Lease), |_, _, _| {},
        );
        match response {
            RunStreamAnswer::Stream { headers, stream } => {
                assert_eq!(headers["content-type"], "text/event-stream; charset=utf-8");
                Ok(stream)
            }
            RunStreamAnswer::Refused(response) => Err((
                response.status.to_string(),
                serde_json::from_slice(&response.body).unwrap_or_else(|_| {
                    Value::String(String::from_utf8_lossy(&response.body).into_owned())
                }),
            )),
        }
    }

    fn user_rows(&self) -> Vec<Value> {
        messages::list(
            &Context::new(self.ctx.projects.clone()),
            &self.workspace,
            &self.conversation,
        )
        .unwrap()
        .into_iter()
        .filter(|row| row.role == "user")
        .map(|row| serde_json::to_value(row).unwrap())
        .collect()
    }

    fn assert_receipt(&self, reply: &Value, key: &str, run: &str) {
        assert_eq!(reply["requestId"], key);
        assert_eq!(reply["incidentId"], key);
        assert_eq!(run_id(reply), run);
        let receipt = &reply["receipt"];
        assert_eq!(receipt["admissionKey"], key);
        assert_eq!(receipt["incidentId"], key);
        assert_eq!(receipt["runId"], run);
        assert_eq!(receipt["workspaceId"], self.workspace);
        assert_eq!(receipt["conversationId"], self.conversation);
        assert_eq!(receipt["workspaceRoot"], self.root);
    }

    fn assert_outcome(&self, runtime: &NativeRuntime, expected: &[&str]) {
        for run in expected {
            await_finished(runtime, &self.ctx, run);
        }
        let mut runs = runtime
            .store
            .list_runs_for_wire()
            .unwrap()
            .into_iter()
            .map(|run| {
                let row: Value = serde_json::from_str(&run.json_stringify()).unwrap();
                row["runId"].as_str().unwrap().to_owned()
            })
            .collect::<Vec<_>>();
        runs.sort();
        let mut expected_runs = expected.to_vec();
        expected_runs.sort_unstable();
        let rows = self.user_rows();
        let ledger = std::fs::read_to_string(self.actor_ledger()).unwrap();
        let events: Vec<Value> = ledger
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        eprintln!("F6 runs={expected:?}, userRows={rows:?}, actorEvents={events:?}");
        assert_eq!(runs, expected_runs, "exactly the expected durable runs");
        assert_eq!(
            rows.len(),
            expected.len(),
            "one visible user row per command"
        );
        assert_eq!(
            events.len(),
            expected.len() * 2,
            "one launch and one receipt at the fake actor per command"
        );
        let answers: Vec<_> = messages::list(&Context::new(self.ctx.projects.clone()), &self.workspace, &self.conversation)
            .unwrap().into_iter().filter(|row| row.role == "assistant").collect();
        for run in expected {
            let row = rows.iter().find(|row| row["runId"] == *run).unwrap();
            assert_eq!(row["id"], format!("desktop-run-user:{run}"));
            assert_eq!(row["body"], DISPLAY);
            // `NOW` never moves, while an answer ends at the real time: for a second message the
            // clock is set back, and it is dated right after the last answer, never above it.
            let above = answers.iter().filter(|answer| answer.run_id.as_deref() != Some(*run) && *run != expected[0]);
            let dated = above.map(|answer| later(&answer.created_at, 2)).max().unwrap_or_else(|| NOW.into());
            assert_eq!(row["createdAt"], dated);
            assert_eq!(
                row["attachments"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| row["id"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                self.attachment_ids,
            );
            assert_eq!(
                events
                    .iter()
                    .filter(|event| **event == json!({"kind":"start","runId":run}))
                    .count(),
                1
            );
            let received: Vec<_> = events
                .iter()
                .filter(|event| event["kind"] == "received" && event["payload"]["runId"] == *run)
                .collect();
            assert_eq!(received.len(), 1);
            assert_eq!(
                received[0]["payload"],
                json!({
                    "runId":run, "prompt":PROMPT, "nativePermission":permission(),
                    "attachmentBatchId":BATCH, "attachmentIds":self.attachment_ids,
                    "attachmentContents":FILES.map(|(_, content)| content),
                })
            );
            let facts = runtime.send_delivery_facts(&self.ctx, run).unwrap();
            assert!(facts.claim_seq.is_some() && facts.claim_seq < facts.delivered_seq);
        }
    }
}

fn receipt(mut stream: ExecutionStream) -> Value {
    let StreamRead::Frame(frame) = stream.recv_timeout(Duration::from_secs(5)).unwrap() else {
        panic!("Send has no receipt frame");
    };
    let frame = std::str::from_utf8(&frame).unwrap();
    let (event, data) = frame.split_once('\n').unwrap();
    assert_eq!(event, "event: send_receipt");
    let body: Value = serde_json::from_str(data.strip_prefix("data: ").unwrap()).unwrap();
    assert_eq!(body["ok"], true, "{body}");
    assert_eq!(body["receipt"]["received"], true, "{body}");
    body
}

fn await_finished(runtime: &NativeRuntime, ctx: &AgentContext, run: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let state = runtime.state(ctx, run).unwrap();
        let state: Value = serde_json::from_str(&state.json_stringify()).unwrap();
        match state["status"].as_str() {
            Some("finished") => {
                wait_settled(runtime, ctx, run);
                return;
            }
            Some("failed" | "cancelled" | "interrupted") => panic!("Send {run} failed: {state}"),
            _ => assert!(
                Instant::now() < deadline,
                "Send {run} did not finish: {state}"
            ),
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[derive(Clone, Copy, Debug)]
enum Replay {
    Sequential,
    Concurrent,
    Reopen,
}
fn run_id(answer: &Value) -> &str {
    answer["runId"].as_str().expect("run id in the Send reply")
}

fn replay(kind: Replay, lose_reply: bool) {
    let bank = Bank::new();
    let key = "f6-draft-retry";
    let mut runtime = bank.open();
    let original = bank.open_send(&runtime, key, "initial-wire-request");
    let saved = bank.user_rows();
    assert_eq!(
        saved.len(),
        1,
        "the response is lost only after the user row is written"
    );
    let persisted_id = saved[0]["runId"].as_str().unwrap();
    let delivered = if lose_reply {
        drop(original);
        None
    } else {
        Some(receipt(original))
    };

    let barrier = std::sync::Barrier::new(2);
    let answers = match kind {
        Replay::Sequential => vec![
            bank.send(&runtime, key, "first-replay"),
            bank.send(&runtime, key, "second-replay"),
        ],
        Replay::Concurrent => std::thread::scope(|scope| {
            let send = |id| {
                barrier.wait();
                bank.send(&runtime, key, id)
            };
            let first = scope.spawn(move || send("concurrent-a"));
            let second = send("concurrent-b");
            vec![first.join().unwrap(), second]
        }),
        Replay::Reopen => {
            await_finished(&runtime, &bank.ctx, persisted_id);
            let journal = Arc::downgrade(&runtime.store);
            drop(runtime);
            // A detached SSE reader can still hold the writer until its thread exits.
            let deadline = Instant::now() + Duration::from_secs(5);
            while journal.strong_count() > 0 {
                assert!(
                    Instant::now() < deadline,
                    "the first journal owner did not close"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
            runtime = bank.open();
            vec![bank.send(&runtime, key, "reopened-replay")]
        }
    };
    eprintln!(
        "F6 {kind:?} lostReply={lose_reply} key={key} durableRun={persisted_id} replayRuns={:?}",
        answers.iter().map(run_id).collect::<Vec<_>>()
    );
    for reply in answers.iter().chain(delivered.iter()) {
        bank.assert_receipt(reply, key, persisted_id);
    }
    bank.assert_outcome(&runtime, &[persisted_id]);
}

#[test]
fn one_send_preserves_the_execution_prompt_and_native_permission() {
    if std::env::var_os("F6_ACTOR_LEDGER").is_some() {
        return recording_actor_process();
    }
    let bank = Bank::new();
    let runtime = bank.open();
    let reply = bank.send(&runtime, "one-send", "wire-one-send");
    let run = run_id(&reply);
    let state_sequence = |reply: &Value| {
        let sequence = reply["stateSeq"].as_u64().expect("text Send state sequence");
        let events = runtime.store.read_run_for_wire(run).unwrap();
        let end = events.iter()
            .position(|event| event.try_value().unwrap()["seq"] == sequence)
            .expect("state sequence matches a durable event") + 1;
        let state = codevalanche_agent_runtime::kernel::replay_wire_events(&events[..end]).unwrap();
        // The wire response adds two decisions at read time. Neither belongs
        // to the durable state. Check both without dropping any replay fields.
        let mut expected = state.try_value().unwrap();
        assert!(expected.get("turnModel").is_none());
        assert!(expected.get("stopBoundary").is_none());
        expected["turnModel"] = json!({
            "selectedModelId": "codex:fixture-model",
            "modelChoice": {
                "connectionId": "fixture", "driverId": "codex",
                "modelId": "fixture-model", "harnessId": "codex"
            }
        });
        expected["stopBoundary"] = json!({"phase": "none"});
        assert_eq!(reply["state"], expected);
        sequence
    };
    let first_sequence = state_sequence(&reply);
    let scheduled_sequence = reply["receipt"]["scheduledSeq"].as_u64().unwrap();
    assert!(first_sequence < scheduled_sequence, "dispatch followed the captured response state");

    await_finished(&runtime, &bank.ctx, run);
    let replay = bank.send(&runtime, "one-send", "wire-one-send-replay");
    assert_eq!(run_id(&replay), run);
    let replay_sequence = state_sequence(&replay);
    assert!(replay_sequence >= scheduled_sequence);
    assert_eq!(replay["state"]["status"], "finished");
    eprintln!("F6 snapshotSeq={first_sequence} scheduledSeq={scheduled_sequence} replaySeq={replay_sequence}");
    bank.assert_outcome(&runtime, &[run]);
}

#[test]
fn only_text_send_publishes_its_origin_on_the_public_start_event() {
    for voice_turn in [false, true] {
        let bank = Bank::new();
        let runtime = bank.open();
        let send = |attempt| receipt(bank.try_open_send(&runtime, "send-origin", attempt, voice_turn).unwrap());
        let answer = send("first");
        let run = run_id(&answer);
        await_finished(&runtime, &bank.ctx, run);
        assert_eq!(run_id(&send("retry")), run);
        let response = RunsService::new(runtime.clone()).dispatch(&bank.ctx, &AgentRequest {
            method: "GET".into(), path: format!("{RUNS}/{run}/events"), query: Default::default(),
            query_pairs: vec![], headers: Default::default(), cancelled: Arc::new(AtomicBool::new(false)),
            body: BodyState::Absent,
        }, &Lease).unwrap();
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        let start = &body["events"][0];
        assert_eq!(start["kind"], "run.started");
        assert_eq!(start["runId"], run);
        assert_eq!(start["payload"].get("studioTextSend").and_then(Value::as_bool), (!voice_turn).then_some(true));
        assert!(start["payload"].get("studioSendV1").is_none());
        bank.assert_outcome(&runtime, &[run]);
    }
}

#[test]
fn replay_sequentially() {
    replay(Replay::Sequential, false);
}
#[test]
fn replay_concurrently() {
    replay(Replay::Concurrent, false);
}
#[test]
fn replay_after_reopening_the_journal() {
    replay(Replay::Reopen, false);
}
#[test]
fn lost_saved_reply_then_sequential_retry() {
    replay(Replay::Sequential, true);
}
#[test]
fn lost_saved_reply_then_concurrent_retry() {
    replay(Replay::Concurrent, true);
}
#[test]
fn lost_saved_reply_then_retry_after_reopening_the_journal() {
    replay(Replay::Reopen, true);
}

#[test]
fn two_clients_submit_the_same_fresh_id_concurrently() {
    let bank = Bank::new();
    let runtime = bank.open();
    let key = "same-fresh-id";
    let barrier = std::sync::Barrier::new(2);
    let (a, b) = std::thread::scope(|scope| {
        let send = |client| {
            barrier.wait();
            bank.send(&runtime, key, client)
        };
        let first = scope.spawn(move || send("client-a"));
        let second = send("client-b");
        (first.join().unwrap(), second)
    });
    let run = run_id(&a);
    eprintln!(
        "F6 two concurrent clients key={key}, clientRuns={run:?},{:?}",
        run_id(&b)
    );
    bank.assert_receipt(&a, key, run);
    bank.assert_receipt(&b, key, run);
    bank.assert_outcome(&runtime, &[run]);
}

/// Tipar 18: two different commands sent to one conversation at the same
/// moment each get their own answer. One starts a run; the other is refused
/// in words that name that run, and nothing is started twice.
#[test]
fn two_commands_started_at_once_each_get_their_own_answer() {
    let bank = Bank::new();
    let runtime = bank.open();
    let barrier = std::sync::Barrier::new(2);
    let (a, b) = std::thread::scope(|scope| {
        let send = |key, client| {
            barrier.wait();
            (key, bank.try_send(&runtime, key, client))
        };
        let first = scope.spawn(move || send("at-once-a", "client-a"));
        let second = send("at-once-b", "client-b");
        (first.join().unwrap(), second)
    });
    eprintln!("T18 two commands at once a={a:?} b={b:?}");
    let ((won_key, won), (lost_key, lost)) = match (a, b) {
        ((ka, Ok(ra)), (kb, Err(eb))) => ((ka, ra), (kb, eb)),
        ((ka, Err(ea)), (kb, Ok(rb))) => ((kb, rb), (ka, ea)),
        other => panic!("expected one run and one refusal, got {other:?}"),
    };
    let run = run_id(&won);
    bank.assert_receipt(&won, won_key, run);
    let (status, body) = lost;
    assert!(status.contains("409"), "refusal status {status}");
    assert_eq!(body["requestId"], lost_key);
    assert_eq!(body["reason"], "conversation_run_already_running");
    assert_eq!(body["holdingRunId"], run, "the refusal names the run that is working");
    bank.assert_outcome(&runtime, &[run]);
}

#[test]
fn same_text_with_two_keys_is_two_runs_and_two_effects() {
    let bank = Bank::new();
    let runtime = bank.open();
    let a = bank.send(&runtime, "first-click", "first-wire");
    await_finished(&runtime, &bank.ctx, run_id(&a));
    let b = bank.send(&runtime, "second-click", "second-wire");
    assert_ne!(run_id(&a), run_id(&b));
    bank.assert_outcome(&runtime, &[run_id(&a), run_id(&b)]);
}

/// Stop for the first message, pressed while it was visible but handled only
/// after it ended and the second message started: the second run keeps
/// working, its queue is not paused, and after reopening the history keeps
/// the order of the two messages.
#[test]
fn delayed_stop_for_the_first_message_leaves_the_second_running_and_history_in_order() {
    let bank = Bank::new();
    bank.live_clock.store(true, std::sync::atomic::Ordering::SeqCst);
    let mut runtime = bank.open();
    let first = run_id(&bank.send(&runtime, "intent-first", "wire-first")).to_owned();
    // Pressed while the first run is visible; handled only after the second started.
    let pressed_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    await_finished(&runtime, &bank.ctx, &first);

    let hold = bank.actor_ledger().with_extension("hold");
    std::fs::write(&hold, b"hold").unwrap();
    let second = run_id(&bank.send(&runtime, "intent-second", "wire-second")).to_owned();
    assert_ne!(first, second, "two intents are two runs");
    let deadline = Instant::now() + Duration::from_secs(10);
    while !runtime.execution_status(&bank.ctx, &second).unwrap().running {
        assert!(Instant::now() < deadline, "the second run must be working");
        std::thread::park_timeout(Duration::from_millis(10));
    }

    let response = RunsService::new(runtime.clone())
        .dispatch(&bank.ctx, &AgentRequest {
            method: "POST".into(), path: format!("{RUNS}/{first}/cancel"), query: Default::default(),
            query_pairs: vec![], headers: Default::default(), cancelled: Arc::new(AtomicBool::new(false)),
            body: BodyState::Json(json!({"reason":"user","pressedAt":pressed_at})),
        }, &Lease)
        .unwrap();
    let late: Value = serde_json::from_slice(&response.body).unwrap();
    eprintln!("P14 late Stop for {first} while {second} works: {late}");
    assert_eq!(late["runId"], first.as_str(), "{late}");
    assert_eq!(late["ok"], false, "{late}");
    assert_eq!(late["error"], format!("run_terminal:{first}:run.finished"), "{late}");
    assert!(late.get("stoppedRunId").is_none(), "{late}");
    assert_eq!(late["queuePause"]["attempted"], false, "a late Stop must not pause the second run's queue: {late}");
    let second_state: Value = serde_json::from_str(&runtime.state(&bank.ctx, &second).unwrap().json_stringify()).unwrap();
    assert!(!matches!(second_state["status"].as_str(), Some("cancel_requested" | "cancelled")), "{second_state}");
    assert!(runtime.store.read_run(&second).unwrap().iter()
        .all(|event| !event["kind"].as_str().unwrap_or("").starts_with("run.cancel")));

    std::fs::remove_file(&hold).unwrap();
    await_finished(&runtime, &bank.ctx, &second);
    let launches = std::fs::read_to_string(bank.actor_ledger()).unwrap();
    assert_eq!(launches.lines().filter(|line| line.contains("\"kind\":\"start\"")).count(), 2, "{launches}");

    let journal = Arc::downgrade(&runtime.store);
    drop(runtime);
    let deadline = Instant::now() + Duration::from_secs(5);
    while journal.strong_count() > 0 {
        assert!(Instant::now() < deadline, "the first journal owner did not close");
        std::thread::park_timeout(Duration::from_millis(20));
    }
    runtime = bank.open();
    let history: Vec<(String, String)> = messages::list(
        &Context::new(bank.ctx.projects.clone()), &bank.workspace, &bank.conversation,
    ).unwrap().into_iter().map(|row| {
        let row = serde_json::to_value(row).unwrap();
        (row["role"].as_str().unwrap().to_owned(), row["runId"].as_str().unwrap_or("").to_owned())
    }).collect();
    eprintln!("P14 history after reopen: {history:?}");
    let users: Vec<_> = history.iter().filter(|(role, _)| role == "user").map(|(_, run)| run.as_str()).collect();
    assert_eq!(users, [first.as_str(), second.as_str()], "{history:?}");
    let position = |role: &str, run: &str| history.iter().position(|row| row.0 == role && row.1 == run);
    for (role, run) in history.iter().filter(|(role, _)| role != "user") {
        assert!(position(role, run) > position("user", run), "a reply follows its own message: {history:?}");
        if run == &first {
            assert!(position(role, run) < position("user", &second), "{history:?}");
        }
    }
    let state: Value = serde_json::from_str(&runtime.state(&bank.ctx, &second).unwrap().json_stringify()).unwrap();
    assert_eq!(state["status"], "finished", "{state}");
}

// ---------------------------------------------------------------------------
// P14 T3: every declared interleaving of Stop, Send and reconnect, including
// two windows (two clients of one engine), as one table. Each row is a script;
// after every row the same invariants are checked: no run is stopped unless a
// Stop named it, one terminal event per run, journal sequences strictly
// increasing without duplicates, one user row per intent, and after reopening
// the history keeps the order of admission.

#[derive(Clone, Copy, Debug)]
enum Press {
    /// Pressed now, while the person sees the named run.
    Now,
    /// Pressed before any run in the scene started (a press that cannot name it).
    BeforeStart,
}

#[derive(Clone, Copy, Debug)]
enum Step {
    /// The next launched run keeps working until released or stopped.
    Hold,
    Release,
    /// Send an intent from a window; the run id is remembered under the key.
    Send(&'static str, usize),
    /// Send whose reply is lost before it is read (reconnect follows).
    SendLost(&'static str, usize),
    /// Send expected to be refused while another run of the conversation works.
    SendBusy(&'static str, usize),
    /// Stop aimed at the run of the key, from a window.
    Stop(&'static str, usize, Press),
    /// Both steps at the same moment, from their own windows.
    Together(&'static Step, &'static Step),
    /// Wait until the run of the key reaches its end.
    Settle(&'static str),
    /// Close the engine and open it again from disk.
    Reopen,
}

struct Scene<'a> {
    bank: &'a Bank,
    runtime: Option<Arc<NativeRuntime>>,
    runs: std::sync::Mutex<Vec<(String, String)>>,
    stopped: std::sync::Mutex<Vec<String>>,
    refused_sends: std::sync::Mutex<Vec<String>>,
}

impl Scene<'_> {
    fn rt(&self) -> &Arc<NativeRuntime> {
        self.runtime.as_ref().unwrap()
    }
    fn run(&self, key: &str) -> String {
        self.runs.lock().unwrap().iter().find(|(k, _)| k == key)
            .unwrap_or_else(|| panic!("no run for {key}")).1.clone()
    }
    fn remember(&self, key: &str, run: &str) {
        let mut runs = self.runs.lock().unwrap();
        match runs.iter().find(|(k, _)| k == key) {
            Some((_, known)) => assert_eq!(known, run, "one key keeps one run"),
            None => runs.push((key.to_owned(), run.to_owned())),
        }
    }
    fn window(&self, window: usize) -> AgentContext {
        AgentContext { request_id: format!("window-{window}"), ..self.bank.ctx.clone() }
    }
    fn wait_working(&self, run: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !self.rt().execution_status(&self.bank.ctx, run).unwrap().running {
            assert!(Instant::now() < deadline, "{run} must be working");
            std::thread::park_timeout(Duration::from_millis(5));
        }
    }
    fn apply(&self, step: &Step) {
        let hold = self.bank.actor_ledger().with_extension("hold");
        match *step {
            Step::Hold => std::fs::write(&hold, b"hold").unwrap(),
            Step::Release => { let _ = std::fs::remove_file(&hold); }
            Step::Send(key, window) => {
                match self.bank.try_send(self.rt(), key, &format!("{key}-w{window}")) {
                    Ok(reply) => {
                        let run = run_id(&reply).to_owned();
                        self.bank.assert_receipt(&reply, key, &run);
                        self.remember(key, &run);
                    }
                    Err((status, body)) => {
                        assert!(status.contains("409") && body["reason"] == "conversation_run_already_running",
                            "Send {key}: {status} {body}");
                        self.refused_sends.lock().unwrap().push(key.to_owned());
                    }
                }
            }
            Step::SendLost(key, window) => {
                drop(self.bank.open_send(self.rt(), key, &format!("{key}-lost-w{window}")));
                let row = self.bank.user_rows().into_iter()
                    .find(|row| row["id"].as_str().is_some_and(|id| id.starts_with("desktop-run-user:"))
                        && !self.runs.lock().unwrap().iter().any(|(_, run)| row["runId"] == run.as_str()))
                    .expect("the lost Send wrote its user row");
                self.remember(key, row["runId"].as_str().unwrap());
            }
            Step::SendBusy(key, window) => {
                let (status, body) = self.bank.try_send(self.rt(), key, &format!("{key}-busy-w{window}"))
                    .expect_err("a second intent while a run works is refused");
                assert!(status.contains("409"), "{status} {body}");
                assert_eq!(body["reason"], "conversation_run_already_running", "{body}");
                let holding = body["holdingRunId"].as_str().unwrap();
                assert!(self.runs.lock().unwrap().iter().any(|(_, run)| run == holding), "{body}");
            }
            Step::Stop(key, window, press) => {
                let run = self.run(key);
                let pressed = match press {
                    Press::Now => chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    Press::BeforeStart => NOW.to_owned(),
                };
                let response = RunsService::new(self.rt().clone())
                    .dispatch(&self.window(window), &AgentRequest {
                        method: "POST".into(), path: format!("{RUNS}/{run}/cancel"), query: Default::default(),
                        query_pairs: vec![], headers: Default::default(), cancelled: Arc::new(AtomicBool::new(false)),
                        body: BodyState::Json(json!({"reason":"user","pressedAt":pressed})),
                    }, &Lease)
                    .unwrap();
                let answer: Value = serde_json::from_slice(&response.body).unwrap();
                assert_eq!(answer["runId"], run.as_str(), "Stop answers for its own run: {answer}");
                let others_working = self.runs.lock().unwrap().iter().any(|(_, other)| other != &run
                    && self.rt().execution_status(&self.bank.ctx, other).is_ok_and(|status| status.running));
                assert!(!(others_working && answer["stoppedRunId"].is_null() && answer["queuePause"]["attempted"] == true),
                    "a Stop that stopped nothing never pauses the queue of the run that works: {answer}");
                if let Some(stopped) = answer["stoppedRunId"].as_str() {
                    assert_eq!(stopped, run, "{answer}");
                    self.stopped.lock().unwrap().push(run.clone());
                }
                if matches!(press, Press::BeforeStart) {
                    assert_eq!(answer["ok"], false, "{answer}");
                    assert_eq!(answer["error"], "stop_target_started_after_press", "{answer}");
                }
            }
            Step::Together(a, b) => {
                let barrier = std::sync::Barrier::new(2);
                std::thread::scope(|scope| {
                    let left = scope.spawn(|| { barrier.wait(); self.apply(a) });
                    barrier.wait();
                    self.apply(b);
                    left.join().unwrap();
                });
            }
            Step::Settle(key) => {
                let run = self.run(key);
                wait_settled(self.rt(), &self.bank.ctx, &run);
            }
            Step::Reopen => unreachable!("handled by the scene owner"),
        }
    }
}

fn status_of(runtime: &NativeRuntime, ctx: &AgentContext, run: &str) -> String {
    let state: Value = serde_json::from_str(&runtime.state(ctx, run).unwrap().json_stringify()).unwrap();
    state["status"].as_str().unwrap().to_owned()
}

fn play(name: &str, steps: &[Step], expected: &[(&str, &str)]) {
    let bank = Bank::new();
    bank.live_clock.store(true, std::sync::atomic::Ordering::SeqCst);
    let mut scene = Scene {
        bank: &bank, runtime: Some(bank.open()), runs: Default::default(),
        stopped: Default::default(), refused_sends: Default::default(),
    };
    for step in steps {
        if let Step::Reopen = step {
            let journal = Arc::downgrade(&scene.rt().store);
            for (_, run) in scene.runs.lock().unwrap().iter() {
                wait_settled(scene.rt(), &bank.ctx, run);
            }
            scene.runtime = None;
            let deadline = Instant::now() + Duration::from_secs(5);
            while journal.strong_count() > 0 {
                assert!(Instant::now() < deadline, "{name}: the first journal owner did not close");
                std::thread::park_timeout(Duration::from_millis(20));
            }
            scene.runtime = Some(bank.open());
        } else {
            scene.apply(step);
        }
    }
    let _ = std::fs::remove_file(bank.actor_ledger().with_extension("hold"));
    let runs = scene.runs.lock().unwrap().clone();
    for (_, run) in &runs {
        wait_settled(scene.rt(), &bank.ctx, run);
    }
    let stopped = scene.stopped.lock().unwrap().clone();
    let mut outcome = vec![];
    for (key, want) in expected {
        let got = match runs.iter().find(|(k, _)| k == key) {
            Some((_, run)) => status_of(scene.rt(), &bank.ctx, run),
            None => "refused".to_owned(),
        };
        outcome.push(format!("{key}={got}"));
        assert!(want.split('|').any(|want| want == got), "{name}: {key} is {got}, expected {want}");
    }
    for (key, run) in &runs {
        let events = scene.rt().store.read_run(run).unwrap();
        let seqs: Vec<u64> = events.iter().map(|event| event["seq"].as_u64().unwrap()).collect();
        assert!(seqs.windows(2).all(|pair| pair[0] < pair[1]), "{name}: {key} sequences {seqs:?}");
        assert_eq!(events[0]["kind"], "run.started", "{name}: {key}");
        let terminal: Vec<_> = events.iter()
            .filter(|event| matches!(event["kind"].as_str(), Some("run.finished" | "run.failed" | "run.cancelled")))
            .collect();
        assert_eq!(terminal.len(), 1, "{name}: {key} has one end: {terminal:?}");
        let cancelled = events.iter().any(|event| event["kind"].as_str().is_some_and(|kind| kind.starts_with("run.cancel")));
        assert!(!cancelled || stopped.contains(run), "{name}: {key} was stopped by a Stop that did not name it");
    }
    let users = bank.user_rows();
    assert_eq!(users.len(), runs.len(), "{name}: one user row per intent: {users:?}");
    // Reopen from disk: the history keeps admission order, a reply after its message.
    let journal = Arc::downgrade(&scene.rt().store);
    drop(scene);
    let deadline = Instant::now() + Duration::from_secs(5);
    while journal.strong_count() > 0 {
        assert!(Instant::now() < deadline, "{name}: the journal owner did not close");
        std::thread::park_timeout(Duration::from_millis(20));
    }
    let history: Vec<(String, String)> = messages::list(
        &Context::new(bank.ctx.projects.clone()), &bank.workspace, &bank.conversation,
    ).unwrap().into_iter().map(|row| {
        let row = serde_json::to_value(row).unwrap();
        (row["role"].as_str().unwrap().to_owned(), row["runId"].as_str().unwrap_or("").to_owned())
    }).collect();
    let order: Vec<&str> = history.iter().filter(|(role, _)| role == "user").map(|(_, run)| run.as_str()).collect();
    assert_eq!(order, runs.iter().map(|(_, run)| run.as_str()).collect::<Vec<_>>(), "{name}: {history:?}");
    let at = |role: &str, run: &str| history.iter().position(|row| row.0 == role && row.1 == run);
    for (index, (role, run)) in history.iter().enumerate() {
        if role != "user" {
            assert!(at("user", run).is_some_and(|user| user < index), "{name}: reply before its message {history:?}");
            if let Some(next) = runs.iter().position(|(_, r)| r == run).and_then(|i| runs.get(i + 1)) {
                assert!(index < at("user", &next.1).unwrap(), "{name}: reply after the next message {history:?}");
            }
        }
    }
    eprintln!("P14 {name}: {} ; stopped={stopped:?}", outcome.join(" "));
}

use Step::*;
const STOP_A_W1: Step = Stop("a", 1, Press::Now);
const STOP_A_W2: Step = Stop("a", 2, Press::Now);
const SEND_B_W2: Step = Send("b", 2);
const SEND_A_W2: Step = Send("a", 2);

#[test]
fn p14_stop_send_and_reconnect_interleavings() {
    let table: &[(&str, &[Step], &[(&str, &str)])] = &[
        ("stop the live run, then send the next",
            &[Hold, Send("a", 1), STOP_A_W1, Settle("a"), Release, Send("b", 1)],
            &[("a", "cancelled"), ("b", "finished")]),
        ("stop after the run ended, before the next send",
            &[Send("a", 1), Settle("a"), STOP_A_W1, Send("b", 1)],
            &[("a", "finished"), ("b", "finished")]),
        ("late stop for the first run while the second works",
            &[Send("a", 1), Settle("a"), Hold, Send("b", 1), STOP_A_W1, Release],
            &[("a", "finished"), ("b", "finished")]),
        ("late stop for the first run from the other window while the second works",
            &[Send("a", 1), Settle("a"), Hold, Send("b", 1), STOP_A_W2, Release],
            &[("a", "finished"), ("b", "finished")]),
        ("a press made before the next run started cannot stop it",
            &[Send("a", 1), Settle("a"), Hold, Send("b", 1), Stop("b", 1, Press::BeforeStart), Release],
            &[("a", "finished"), ("b", "finished")]),
        ("send while busy is refused; stop; the same intent again starts once",
            &[Hold, Send("a", 1), SendBusy("b", 1), STOP_A_W1, Settle("a"), Release, Send("b", 1), Send("b", 2)],
            &[("a", "cancelled"), ("b", "finished")]),
        ("lost reply, stop from the other window, reconnect with the same intent",
            &[Hold, SendLost("a", 1), STOP_A_W2, Settle("a"), Release, Send("a", 1)],
            &[("a", "cancelled")]),
        ("lost reply, engine reopened, reconnect with the same intent, then the next",
            &[SendLost("a", 1), Reopen, Send("a", 1), Send("b", 2)],
            &[("a", "finished"), ("b", "finished")]),
        ("stop, engine reopened, late stop again, then the next",
            &[Hold, Send("a", 1), STOP_A_W1, Settle("a"), Release, Reopen, STOP_A_W2, Send("b", 1)],
            &[("a", "cancelled"), ("b", "finished")]),
        ("two windows press Stop on the same run at once",
            &[Hold, Send("a", 1), Together(&STOP_A_W1, &STOP_A_W2), Settle("a"), Release, Send("b", 1)],
            &[("a", "cancelled"), ("b", "finished")]),
        ("two windows send the same intent at once",
            &[Together(&Send("a", 1), &SEND_A_W2), Settle("a"), Send("b", 2)],
            &[("a", "finished"), ("b", "finished")]),
        ("stop in one window while the other sends the next intent",
            &[Hold, Send("a", 1), Together(&STOP_A_W1, &SEND_B_W2), Settle("a"), Release],
            &[("a", "cancelled"), ("b", "finished|refused")]),
        ("late stop for the first run while the other window sends the next",
            &[Send("a", 1), Settle("a"), Hold, Together(&STOP_A_W1, &SEND_B_W2), Release],
            &[("a", "finished"), ("b", "finished")]),
    ];
    // P14_ROUNDS repeats the whole table (the concurrent rows race differently each time).
    let rounds: usize = std::env::var("P14_ROUNDS").ok().and_then(|n| n.parse().ok()).unwrap_or(1);
    for round in 0..rounds {
        for (name, steps, expected) in table {
            play(&format!("{name} #{round}"), steps, expected);
        }
    }
    println!("P14 interleavings: {} rows x {rounds} rounds passed", table.len());
}

/// P11 T3 inventory at the engine: one intent key reaches the engine through
/// every Send and retry entry (event-stream Send, lost reply, two windows at
/// once, plain JSON fallback, receipt lookup, engine reopened); it is one run
/// and one delivery. A second key with the very same words is a second run.
#[test]
fn p11_every_send_entry_with_one_key_is_one_effect_and_two_keys_are_two() {
    let bank = Bank::new();
    bank.live_clock.store(true, std::sync::atomic::Ordering::SeqCst);
    let mut runtime = bank.open();
    let key = "p11-one-intent";
    drop(bank.open_send(&runtime, key, "lost-first-reply"));
    let run = bank.user_rows()[0]["runId"].as_str().unwrap().to_owned();
    let mut entries: Vec<(&str, String)> = vec![];
    let barrier = std::sync::Barrier::new(2);
    let (a, b) = std::thread::scope(|scope| {
        let send = |window| { barrier.wait(); bank.send(&runtime, key, window) };
        let left = scope.spawn(move || send("window-1"));
        let right = send("window-2");
        (left.join().unwrap(), right)
    });
    entries.push(("send, window 1", run_id(&a).to_owned()));
    entries.push(("send, window 2", run_id(&b).to_owned()));
    let (status, json) = bank.send_json(&runtime, key);
    eprintln!("P11 JSON fallback: {status} runId={}", json["runId"]);
    if status == 200 {
        entries.push(("send, plain JSON", json["runId"].as_str().unwrap_or("").to_owned()));
    } else {
        assert!(json["runId"].is_null() || json["runId"] == run.as_str(), "{json}");
    }
    let found = bank.lookup(&runtime, key);
    entries.push(("receipt lookup", found["runId"].as_str().unwrap_or("").to_owned()));
    await_finished(&runtime, &bank.ctx, &run);
    let journal = Arc::downgrade(&runtime.store);
    drop(runtime);
    let deadline = Instant::now() + Duration::from_secs(5);
    while journal.strong_count() > 0 {
        assert!(Instant::now() < deadline, "the first journal owner did not close");
        std::thread::park_timeout(Duration::from_millis(20));
    }
    runtime = bank.open();
    entries.push(("send after reopen", run_id(&bank.send(&runtime, key, "after-reopen")).to_owned()));
    entries.push(("receipt after reopen", bank.lookup(&runtime, key)["runId"].as_str().unwrap_or("").to_owned()));
    eprintln!("P11 entries for one key: {entries:?}");
    for (entry, got) in &entries {
        assert_eq!(got, &run, "{entry} must name the one run of the key");
    }
    let other = run_id(&bank.send(&runtime, "p11-second-intent", "second")).to_owned();
    assert_ne!(other, run, "the same words under a second key are a second intent");
    await_finished(&runtime, &bank.ctx, &other);
    let ledger = std::fs::read_to_string(bank.actor_ledger()).unwrap();
    let starts: Vec<Value> = ledger.lines().map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|event| event["kind"] == "start").collect();
    assert_eq!(starts, [json!({"kind":"start","runId":run}), json!({"kind":"start","runId":other})],
        "one delivery for one key, two for two");
    assert_eq!(bank.user_rows().len(), 2);
}

#[path = "support/send_receipt_cost.rs"]
mod send_receipt_cost;
