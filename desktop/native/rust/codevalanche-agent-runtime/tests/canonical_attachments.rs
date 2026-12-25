//! Ordinary composer admission through the exact production FN4 transcript adapter.
include!("support/run_runtime.rs");
// The included desktop owner also implements goal evidence, whose unrelated
// path canonicalization needs a name in this crate's test-only composition.
extern crate self as dunce;
pub use std::fs::canonicalize;
#[path = "../../../../src-tauri/src/native_composition/agents_owners_transcript.rs"]
pub(crate) mod transcript_adapter;
mod agents_owners { pub(crate) use super::transcript_adapter as transcript; }
#[path = "../../../../src-tauri/src/native_composition/fn4_run_evidence.rs"]
mod fn4_run_evidence;
mod agents {
    pub(super) fn composed_runtime() -> Option<std::sync::Arc<super::NativeRuntime>> { None }
}
/// The production adapter schedules the model-written recap on its own thread;
/// this test owns no AI connections, so the recap is a no-op here.
mod native_composition {
    pub mod agents_recap {
        pub(crate) fn schedule(_: &crate::AgentContext, _: &crate::TranscriptWrite) {}
    }
}
use codevalanche_conversations::{attachments, conversations, messages, projection, Context};

struct Conversations {
    root: std::path::PathBuf,
}
impl ConversationOwner for Conversations {
    fn archive_deletions(
        &self,
        _: &AgentContext,
        _: &RunScope,
    ) -> AgentResult<Vec<ArchiveDeletion>> {
        Ok(vec![])
    }
    fn read_scope(
        &self,
        ctx: &AgentContext,
        wid: &str,
        cid: Option<&str>,
        _: Option<&str>,
    ) -> AgentResult<RunScope> {
        Ok(RunScope {
            tenant_id: ctx.projects.tenant_id.clone(),
            actor_id: ctx.projects.owner_id.clone(),
            workspace_id: wid.into(),
            workspace_root: self.root.clone(),
            conversation_id: cid.unwrap_or("default").into(),
        })
    }
    fn resolve(
        &self,
        ctx: &AgentContext,
        wid: &str,
        cid: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.read_scope(ctx, wid, cid, key)
    }
    fn persist(&self, ctx: &AgentContext, write: &TranscriptWrite) -> AgentResult<()> {
        transcript_adapter::persist(ctx, write)
    }
    fn recorded_run_replies(&self, ctx: &AgentContext, scope: &RunScope, runs: &[&str]) -> AgentResult<Vec<bool>> {
        Ok(messages::recorded_run_replies(&Context::new(ctx.projects.clone()), &scope.workspace_id, &scope.conversation_id, runs)?)
    }
}
fn check_projection(store: &Context, wid: &str, cid: &str, expected: &[Value]) {
    let rows = messages::list(store, wid, cid).unwrap();
    assert_eq!(
        rows.len(),
        2,
        "duplicate transcript retries remain one user and one answer"
    );
    let user = rows.iter().find(|m| m.role == "user").unwrap();
    assert!(messages::canonical(user));
    assert!(rows
        .iter()
        .find(|m| m.role == "assistant")
        .unwrap()
        .extra
        .get("attachments")
        .is_none());
    assert_eq!(user.body.to_utf8_lossy(), "Read my documents");
    assert_eq!(
        user.extra.get("attachments"),
        Some(&json!(expected)),
        "canonical user message retains ordered attachment summaries"
    );
    let source: projection::SourceSnapshot = serde_json::from_value(json!({"activity":{"entries":[]},"agentLoops":{"runs":[]},"assistantHistory":{"turns":[]},"readiness":null,"canonicalEvidence":null})).unwrap();
    let entries =
        projection::assemble(wid, &store.projects.tenant_id, cid, &rows, &source).unwrap();
    let user = entries.iter().find(|e| e.kind == "user").unwrap();
    assert_eq!(
        serde_json::to_value(user).unwrap()["attachments"],
        json!(expected)
    );
}
fn round_trip(queued: bool) {
    let parent = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let tmp = tempfile::tempdir_in(parent).unwrap();
    let now = "2026-10-28T13:00:00.000Z";
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: tmp.path().join("projects"),
        profile_dir: tmp.path().join("profile"),
        home_dir: tmp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "fixture-user".into(),
        now: now.into(),
        authorization: None,
    };
    let made = codevalanche_projects::registry::handle(
        &projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Synthetic attachment regression"}),
    )
    .unwrap();
    let wid = made["workspace"]["id"].as_str().unwrap();
    let root = std::path::PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
    let store = Context::new(projects.clone());
    let cid = conversations::create(&store, wid, &json!({})).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut uploads = vec![];
    for (name, bytes) in [
        ("same.txt", b"first document\r\n".as_slice()),
        ("same.txt", b"second document\0\xff".as_slice()),
    ] {
        uploads.push(attachments::upload(&store, wid, &json!({"batchId":"batch_attachment","fileName":name,"mimeType":"text/plain","contentBase64":base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes)})).unwrap());
    }
    // The request order differs from upload/index order and repeats an id.
    let ids = json!([uploads[1]["id"], uploads[0]["id"], uploads[1]["id"]]);
    let expected = vec![uploads[1].clone(), uploads[0].clone()];
    let ctx = AgentContext {
        projects,
        request_id: "request-attachment".into(),
        now: now.into(),
    };
    let owners = Arc::new(Owners {
        log: Arc::new(Mutex::new(vec![])),
        root: root.clone(),
    });
    let conversation = Arc::new(Conversations { root });
    let journal = RuntimeStore::open(JournalConfig {
        root_dir: tmp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let runtime = || {
        NativeRuntime::new(
            journal.clone(),
            RuntimeServices {
                materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(
                    owners.clone(),
                )),
                quota: Arc::new(quota::QuotaService::new(owners.clone())),
                effects: owners.clone(),
                artifacts: owners.clone(),
                ai: owners.clone(),
                host: owners.clone(),
                conversations: conversation.clone(),
                queue: owners.clone(),
                plans: owners.clone(),
                actors: Arc::new(CompletedActor),
                receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                    persistence: receipts::ReceiptStore::open(
                        tmp.path(),
                        receipts::ReceiptKey::new("fixture-audit-secret-12345678900000000".into())
                            .unwrap(),
                    )
                    .unwrap(),
                }),
            },
            Arc::new(RealClock),
        )
    };
    let rt = runtime();
    let run_id = if queued {
        "run_queued_attachments"
    } else {
        "run_ordinary_attachments"
    };
    let mut action = json!({"action":"start_run","serverRunId":run_id,"admissionKey":"attachment-key","workspace":{"id":wid,"rootRef":format!("local:{}",conversation.root.display()),"conversationId":cid},"goal":"Read my documents","acceptedPrompt":"Read my documents","engine":{"selectedModelId":"fixture-model","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"fixture-model","harnessId":"claude-code"}}});
    if queued {
        action["workspace"]["queueRequest"] = json!({"displayPrompt":"Read my documents","submittedAt":now,"attachmentBatchId":"batch_attachment","attachmentIds":ids});
    }
    let admission = rt.admit(&ctx, &action).unwrap();
    let tool = json!({"toolCallId":"attachment-tool","capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"fixture-model","harnessId":"claude-code"},"prompt":"Read my documents","attachmentBatchId":"batch_attachment","attachmentIds":ids}});
    rt.request_tool(&ctx, &admission.run_id, &tool).unwrap();
    rt.request_tool(&ctx, &admission.run_id, &tool).unwrap();
    rt.execute(&ctx, &admission.run_id).unwrap();
    let until = std::time::Instant::now();
    let status = loop {
        let status = rt.execution_status(&ctx, &admission.run_id).unwrap();
        if !status.running {
            break status;
        }
        assert!(
            until.elapsed().as_secs() < 10,
            "{status:?}; events={:?}",
            journal
                .read_run(&admission.run_id)
                .unwrap()
                .iter()
                .map(|e| e["kind"].clone())
                .collect::<Vec<_>>()
        );
        std::thread::sleep(std::time::Duration::from_millis(25));
    };
    assert!(status.publication_error.is_none(), "{status:?}");
    assert!(status.transcript_projection_error.is_none(), "{status:?}");
    assert_eq!(
        journal.read_run(&admission.run_id).unwrap().last().unwrap()["kind"],
        "run.finished"
    );
    check_projection(&store, wid, &cid, &expected);
    rt.admit(&ctx, &action).unwrap();
    let resolved = attachments::resolve_for_run(
        &store,
        wid,
        &json!({"runId":admission.run_id,"batchId":"batch_attachment","attachmentIds":ids}),
    )
    .unwrap();
    assert_eq!(resolved[0].bytes, b"second document\0\xff");
    assert_eq!(resolved[1].bytes, b"first document\r\n");
    check_projection(&store, wid, &cid, &expected);
    drop(rt);
    let reopened = Context::new(ctx.projects.clone());
    check_projection(&reopened, wid, &cid, &expected);
    let rehydrated = runtime();
    let event_count = journal.read_run(&admission.run_id).unwrap().len();
    let replay = rehydrated.admit(&ctx, &action).unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.run_id, admission.run_id);
    assert_eq!(
        journal.read_run(&admission.run_id).unwrap().len(),
        event_count
    );
    check_projection(&reopened, wid, &cid, &expected);
    // A wrong batch cannot replace an already persisted canonical attachment.
    let invalid = TranscriptWrite {
        scope: conversation
            .read_scope(&ctx, wid, Some(&cid), None)
            .unwrap(),
        run_id: admission.run_id.clone(),
        message_id: format!("desktop-run-user:{}", admission.run_id),
        role: "user".into(),
        text: "Read my documents".into(),
        created_at: now.into(),
        metadata: json!({"title":"Prompt","modelId":"fixture-model","attachmentRequest":{"attachmentIds":ids,"batchId":"another_batch"}}),
    };
    assert_eq!(
        transcript_adapter::persist(&ctx, &invalid)
            .unwrap_err()
            .code,
        "attachment_not_found"
    );
    check_projection(&reopened, wid, &cid, &expected);
}
#[test]
fn ordinary_composer_attachments_survive_canonical_projection_and_reload() {
    round_trip(false);
}
#[test]
fn queued_attachments_survive_canonical_projection_and_reload() {
    round_trip(true);
}

const FINAL_REPLY: &str = "  Confirmed exact reply\r\nLine 2: \u{021b} \u{1f30a}\n ";

struct ExactReplyActor(Arc<std::sync::atomic::AtomicUsize>, bool);
impl ActorFactory for ExactReplyActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let archive_trace = self.1;
        std::thread::spawn(move || {
            if archive_trace {
                for _ in 0..8 {
                    resources.sink.commit(json!({"kind":"stderr","text":"synthetic archive trace\n".repeat(8192)})).unwrap();
                }
            }
            resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":FINAL_REPLY}})).unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

struct InterruptedReplyWrite {
    inner: Conversations,
    blocked: bool,
    retry_conversation: String,
    archive_fault: Arc<std::sync::atomic::AtomicBool>,
    write_fault: Arc<std::sync::atomic::AtomicBool>,
    assistant_calls: Arc<Mutex<Vec<String>>>,
    reply_probes: Arc<Mutex<Vec<(String, usize)>>>,
}
impl ConversationOwner for InterruptedReplyWrite {
    fn archive_deletions(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        if scope.conversation_id == self.retry_conversation
            && self.archive_fault.swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(AgentError::new(503, "fixture_archive_read_interrupted", "Archive lookup briefly unavailable."));
        }
        self.inner.archive_deletions(ctx, scope)
    }
    fn read_scope(&self, ctx: &AgentContext, wid: &str, cid: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.inner.read_scope(ctx, wid, cid, key)
    }
    fn resolve(&self, ctx: &AgentContext, wid: &str, cid: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.inner.resolve(ctx, wid, cid, key)
    }
    fn persist(&self, ctx: &AgentContext, write: &TranscriptWrite) -> AgentResult<()> {
        if write.role == "assistant" {
            self.assistant_calls.lock().unwrap().push(write.run_id.clone());
            if self.blocked || (write.scope.conversation_id == self.retry_conversation
                && self.write_fault.swap(false, std::sync::atomic::Ordering::SeqCst))
            {
                return Err(AgentError::new(503, "fixture_transcript_interrupted", "Interrupted before writing assistant row."));
            }
        }
        self.inner.persist(ctx, write)
    }
    fn recorded_run_replies(&self, ctx: &AgentContext, scope: &RunScope, runs: &[&str]) -> AgentResult<Vec<bool>> {
        self.reply_probes.lock().unwrap().push((scope.conversation_id.clone(), runs.len()));
        self.inner.recorded_run_replies(ctx, scope, runs)
    }
}

struct StartupLease;
impl codevalanche_agent_runtime::http::RequestLease for StartupLease {
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
}

fn reply_head(transcript: &Context, wid: &str, cid: &str) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    let metadata = transcript.metadata_root(wid, "workspace.read").unwrap().join(".creator");
    let marker: Value = serde_json::from_slice(&std::fs::read(metadata.join("conversation-messages.json")).unwrap()).unwrap();
    let store = marker["storeId"].as_str().unwrap();
    let chat = format!("{:x}", Sha256::digest(cid.as_bytes()));
    std::fs::read(metadata.join("conversation-messages-v2").join(store).join(&chat[..24]).join("HEAD.json")).unwrap()
}

#[test]
fn confirmed_final_reply_survives_two_restarts_before_transcript_write() {
    verify_final_reply_recovery(false);
}

#[test]
fn startup_reply_recovery_retries_transient_faults_in_the_same_runtime() {
    verify_final_reply_recovery(true);
}

fn reply_workspace(now: &str) -> (tempfile::TempDir, codevalanche_projects::ProjectsContext, Value) {
    let tmp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: tmp.path().join("projects"),
        profile_dir: tmp.path().join("profile"),
        home_dir: tmp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "fixture-user".into(),
        now: now.into(),
        authorization: None,
    };
    let made = codevalanche_projects::registry::handle(
        &projects, "POST", None, &Default::default(), &json!({"name":"Synthetic interrupted final reply"}),
    ).unwrap();
    (tmp, projects, made)
}

fn running_after_restart(runtime: &Arc<NativeRuntime>, ctx: &AgentContext) -> Value {
    use codevalanche_agent_runtime::http::{runs::service::RunsService, AgentRequest};
    runtime.mark_studio_interactive();
    let response = RunsService::new(runtime.clone()).dispatch(ctx, &AgentRequest {
        method: "GET".into(), path: "/api/codevalanche-desktop/agent/running".into(), query: Default::default(),
        query_pairs: vec![], headers: Default::default(), body: codevalanche_agent_runtime::workspace::BodyState::Absent,
        cancelled: Default::default(),
    }, &StartupLease).unwrap();
    assert_eq!(response.status, 200);
    serde_json::from_slice(&response.body).unwrap()
}

fn verify_final_reply_recovery(interrupt_recovery: bool) {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    let now = "2026-11-19T13:00:00.000Z";
    let (tmp, projects, made) = reply_workspace(now);
    let wid = made["workspace"]["id"].as_str().unwrap();
    let root = std::path::PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
    let ctx = AgentContext { projects: projects.clone(), request_id: "final-reply-restart".into(), now: now.into() };
    let transcript = Context::new(projects);
    let cid = conversations::create(&transcript, wid, &json!({"title":"Interrupted write"})).unwrap()["id"].as_str().unwrap().to_owned();
    let old = conversations::create(&transcript, wid, &json!({"title":"Old conversation"})).unwrap()["id"].as_str().unwrap().to_owned();
    let complete_chat = conversations::create(&transcript, wid, &json!({"title":"Edited reply"})).unwrap()["id"].as_str().unwrap().to_owned();
    messages::append_raw(&transcript, wid, &old, &json!([{"id":"old-row","conversationId":old,
        "role":"assistant","title":"Old fixture","body":"Existing historical reply","createdAt":now}]).to_string(),
        messages::AppendAuthority::Client).unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let assistant_calls = Arc::new(Mutex::new(Vec::new()));
    let reply_probes = Arc::new(Mutex::new(Vec::new()));
    let archive_fault = Arc::new(AtomicBool::new(false));
    let write_fault = Arc::new(AtomicBool::new(false));
    let config = JournalConfig { root_dir: tmp.path().join("journal"), owner_id: "fixture-owner".into(), external_key: None, created_at: now.into() };
    let open = |interrupted| {
        let mut services = fixture_services(&root);
        services.actors = Arc::new(ExactReplyActor(calls.clone(), interrupted));
        services.conversations = Arc::new(InterruptedReplyWrite {
            inner: Conversations { root: root.clone() }, blocked: interrupted,
            retry_conversation: cid.clone(), archive_fault: archive_fault.clone(), write_fault: write_fault.clone(),
            assistant_calls: assistant_calls.clone(),
            reply_probes: reply_probes.clone(),
        });
        NativeRuntime::new(RuntimeStore::open(config.clone()).unwrap(), services, Arc::new(RealClock))
    };
    let runtime = open(true);
    let action = json!({"action":"start_run","serverRunId":"run_confirmed_reply","admissionKey":"final-reply-key",
        "workspace":{"id":wid,"rootRef":format!("local:{}",root.display()),"conversationId":cid},
        "goal":"Synthetic provider prompt","acceptedPrompt":"Synthetic provider prompt",
        "engine":{"selectedModelId":"fixture-model","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"fixture-model","harnessId":"claude-code"}}});
    let run = runtime.admit(&ctx, &action).unwrap().run_id;
    let previous = json!({"toolCallId":"previous-tool","capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"Previous synthetic step","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"fixture-model","harnessId":"claude-code"}}});
    runtime.request_tool(&ctx, &run, &previous).unwrap();
    let requested = runtime.store.read_run(&run).unwrap().pop().unwrap();
    let instance = requested["payload"]["operation"]["runtimeInstanceId"].as_str().unwrap();
    let mut prior = json!({"toolCallId":"previous-tool","capabilityId":"external_agent.run","providerId":"external-agent"});
    let append_tool = |kind, payload: &Value| codevalanche_agent_runtime::runtime::operations::append_tool(
        &runtime.store, &run, kind, payload, now, runtime.store.owner_id(), instance).unwrap();
    append_tool("tool.started", &prior);
    prior["exitCode"] = json!(0);
    append_tool("tool.exited", &prior);
    prior["output"] = json!({"assistantMessage":"An earlier tool reply that must not replace the final one"});
    append_tool("tool.resolved", &prior);
    runtime.request_tool(&ctx, &run, &json!({"toolCallId":"reply-tool","capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"Synthetic provider prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"fixture-model","harnessId":"claude-code"}}})).unwrap();
    runtime.execute(&ctx, &run).unwrap();
    let settled = wait_settled(&runtime, &ctx, &run);
    assert_eq!(settled.transcript_projection_error.as_deref(), Some("fixture_transcript_interrupted"));
    let events = runtime.store.read_run_full(&run).unwrap();
    assert_eq!(events.last().unwrap()["kind"], "run.finished");
    let resolution = events.iter().find(|event| event["kind"] == "tool.resolved" && event["payload"]["toolCallId"] == "reply-tool").unwrap();
    let exact = resolution["payload"]["output"]["assistantMessage"].as_str().unwrap();
    assert_eq!(exact, FINAL_REPLY);
    assert!(events.last().unwrap()["payload"].get("finalReplySequence").is_none(), "the .12 terminal event is unchanged");
    assert!(messages::list(&transcript, wid, &cid).unwrap().iter().all(|row| row.role != "assistant"));
    drop(runtime);

    // Archive the interrupted run with the production archiver. Subsequent
    // fixture runs leave the archived closing response untouched.
    let store = RuntimeStore::open(config.clone()).unwrap();
    let compaction = store.compact_journal(codevalanche_agent_runtime::journal_compaction::CompactionOptions {
        now_ms: Some(chrono::Utc::now().timestamp_millis() + 8 * 24 * 60 * 60 * 1000),
        force: true, min_archivable_bytes: 1, ..Default::default()
    }).unwrap();
    assert_eq!(compaction.outcome, "committed", "{compaction:?}");
    assert!(compaction.archived_events > 0);
    assert_eq!(store.read_run_full(&run).unwrap(), events);
    drop(store);

    let runtime = open(false);
    let complete_run = |id, key| {
        let mut complete_action = action.clone();
        complete_action["serverRunId"] = json!(id);
        complete_action["admissionKey"] = json!(key);
        complete_action["workspace"]["conversationId"] = json!(complete_chat);
        let complete = runtime.admit(&ctx, &complete_action).unwrap().run_id;
        runtime.request_tool(&ctx, &complete, &previous).unwrap();
        runtime.execute(&ctx, &complete).unwrap();
        assert!(wait_settled(&runtime, &ctx, &complete).transcript_projection_error.is_none());
        let state = runtime.state(&ctx, &complete).unwrap().try_value().unwrap();
        assert_eq!(state["status"], "finished");
        complete
    };
    let complete = complete_run("run_complete_reply", "complete-reply-key");
    let unchanged = complete_run("run_unchanged_reply", "unchanged-reply-key");
    let edited = TranscriptWrite {
        scope: runtime.services.conversations.read_scope(&ctx, wid, Some(&complete_chat), None).unwrap(),
        run_id: complete.clone(), message_id: format!("desktop-run-assistant:{complete}"), role: "assistant".into(),
        text: "User edited the existing reply".into(), created_at: now.into(), metadata: json!({"status":"finished","modelId":"fixture-model"}),
    };
    transcript_adapter::persist(&ctx, &edited).unwrap();
    let complete_rows = messages::list(&transcript, wid, &complete_chat).unwrap();
    assert!(complete_rows.iter().any(|row| row.id == edited.message_id && row.body.to_utf8_lossy() == edited.text));
    let complete_head = reply_head(&transcript, wid, &complete_chat);
    assert_eq!(assistant_calls.lock().unwrap().as_slice(), [run.as_str(), complete.as_str(), unchanged.as_str()]);
    assistant_calls.lock().unwrap().clear();
    drop(runtime);

    let mut repaired_head = None;
    for restart in 1..=2 {
        let reopened = open(false);
        let mut bound = transcript.clone();
        bound.projects.authorization = Some(Arc::new(codevalanche_projects::context::OwnerUnboundAuthorization));
        let runtime = reopened.clone();
        let evidence = fn4_run_evidence::ActorRunEvidence::new(bound.clone(), Arc::new(move || Ok(runtime.clone())));
        if restart == 1 {
            assert!(messages::list(&transcript, wid, &cid).unwrap().iter().all(|row| row.role != "assistant"));
            let mut different_actor = bound.clone();
            different_actor.projects.owner_id = "fixture-other-owner".into();
            messages::RuntimeMessageEvidence::recover_finished_replies_on_startup(&evidence, &different_actor);
            assert!(messages::list(&transcript, wid, &cid).unwrap().iter().all(|row| row.role != "assistant"));
            if interrupt_recovery {
                archive_fault.store(true, Ordering::SeqCst);
                messages::RuntimeMessageEvidence::recover_finished_replies_on_startup(&evidence, &bound);
                assert!(!archive_fault.load(Ordering::SeqCst));
                assert!(messages::list(&transcript, wid, &cid).unwrap().iter().all(|row| row.role != "assistant"));
                write_fault.store(true, Ordering::SeqCst);
                messages::RuntimeMessageEvidence::recover_finished_replies_on_startup(&evidence, &bound);
                assert!(!write_fault.load(Ordering::SeqCst), "same runtime must retry the transcript write");
                assert!(messages::list(&transcript, wid, &cid).unwrap().iter().all(|row| row.role != "assistant"));
                std::thread::scope(|threads| {
                    threads.spawn(|| messages::RuntimeMessageEvidence::recover_finished_replies_on_startup(&evidence, &bound));
                    threads.spawn(|| messages::RuntimeMessageEvidence::recover_finished_replies_on_startup(&evidence, &bound));
                });
            } else {
                messages::RuntimeMessageEvidence::recover_finished_replies_on_startup(&evidence, &bound);
            }
        }
        running_after_restart(&reopened, &ctx);
        let recovered = reopened.store.read_run_full(&run).unwrap();
        assert_eq!(recovered.iter().filter(|event| event["kind"] == "run.finished").count(), 1);
        assert_eq!(recovered, events);
        let rows = messages::list(&transcript, wid, &cid).unwrap();
        let replies = rows.iter().filter(|row| row.role == "assistant").collect::<Vec<_>>();
        assert_eq!(replies.len(), 1, "confirmed final reply missing or duplicated after restart {restart}");
        assert_eq!(replies[0].id, format!("desktop-run-assistant:{run}"));
        assert_eq!(replies[0].body.to_utf8_lossy(), exact);
        let head = reply_head(&transcript, wid, &cid);
        if let Some(expected) = &repaired_head {
            assert_eq!(&head, expected, "recovered reply HEAD changed on the second restart");
        }
        repaired_head = Some(head);
        assert_eq!(reply_head(&transcript, wid, &complete_chat), complete_head, "edited chat HEAD changed on restart {restart}");
        assert_eq!(messages::list(&transcript, wid, &complete_chat).unwrap(), complete_rows);
        let writes = std::mem::take(&mut *assistant_calls.lock().unwrap());
        let expected = match (restart, interrupt_recovery) {
            (1, false) => vec![run.clone()],
            (1, true) => vec![run.clone(), run.clone()],
            _ => vec![],
        };
        assert_eq!(writes, expected, "unexpected transcript write attempts on restart {restart}");
        let probes = std::mem::take(&mut *reply_probes.lock().unwrap());
        assert_eq!(probes.iter().filter(|(chat, _)| chat == &complete_chat).map(|(_, count)| *count).collect::<Vec<_>>(),
            [2], "both completed runs must share one transcript-index probe per restart");
        assert_eq!(messages::list(&transcript, wid, &old).unwrap()[0].body.to_utf8_lossy(), "Existing historical reply");
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    messages::remove_runs(&transcript, wid, &cid, &[run.clone()]).unwrap();
    open(false).recover_finished_run_replies_at_startup(&ctx, None);
    assert!(messages::list(&transcript, wid, &cid).unwrap().iter().all(|row| row.run_id.as_deref() != Some(run.as_str())));
    assert!(assistant_calls.lock().unwrap().is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[path = "support/resolved_studio_reply.rs"]
mod resolved_studio_reply;

/// The application closed between the durable external result and the run's
/// terminal event. The tool answered, but the run never reported success.
#[test]
fn resolved_studio_reply_survives_restart_before_run_finished_without_reexecution() {
    resolved_studio_reply::messages_first();
}

/// A stopped reply whose transcript row could not be written: the words the
/// agent had already said are put back at the next start, once, above what was
/// written after the Stop. A row the person removed stays removed.
#[test]
fn the_part_said_before_a_stop_survives_a_failed_transcript_write() {
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    const PART: &str = "The part written before the Stop.";
    struct StoppedActor(Arc<AtomicUsize>);
    impl ActorFactory for StoppedActor {
        fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
            let (done, completion) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let delta = json!({"format":"codevalanche.assistant_delta.v1","source":"claude_cli","itemId":"part","text":PART,"done":false});
                resources.sink.commit(json!({"kind":"stdout","text":format!("{delta}\n")})).unwrap();
                while !inbox.stop_requested() {
                    std::thread::park_timeout(std::time::Duration::from_millis(5));
                }
                done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: Some("cancelled".into()) }).unwrap();
            });
            Ok(RunningActor { handle, completion })
        }
    }
    let tmp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let now = "2026-11-19T13:00:00.000Z";
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: tmp.path().join("projects"),
        profile_dir: tmp.path().join("profile"),
        home_dir: tmp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "fixture-user".into(),
        now: now.into(),
        authorization: None,
    };
    let made = codevalanche_projects::registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"Stopped reply"})).unwrap();
    let wid = made["workspace"]["id"].as_str().unwrap();
    let root = std::path::PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
    let ctx = AgentContext { projects: projects.clone(), request_id: "stopped-reply".into(), now: now.into() };
    let transcript = Context::new(projects);
    let cid = conversations::create(&transcript, wid, &json!({"title":"Stopped"})).unwrap()["id"].as_str().unwrap().to_owned();
    let calls = Arc::new(AtomicUsize::new(0));
    let write_fault = Arc::new(AtomicBool::new(false));
    let config = JournalConfig { root_dir: tmp.path().join("journal"), owner_id: "fixture-owner".into(), external_key: None, created_at: now.into() };
    let open = |blocked| {
        let mut services = fixture_services(&root);
        services.actors = Arc::new(StoppedActor(calls.clone()));
        services.conversations = Arc::new(InterruptedReplyWrite {
            inner: Conversations { root: root.clone() }, blocked,
            retry_conversation: cid.clone(), archive_fault: Default::default(), write_fault: write_fault.clone(),
            assistant_calls: Default::default(), reply_probes: Default::default(),
        });
        NativeRuntime::new(RuntimeStore::open(config.clone()).unwrap(), services, Arc::new(RealClock))
    };
    let replies = || messages::list(&transcript, wid, &cid).unwrap().into_iter().filter(|row| row.role == "assistant").collect::<Vec<_>>();
    let runtime = open(true);
    let run = runtime.admit(&ctx, &json!({"action":"start_run","serverRunId":"run_stopped_reply","admissionKey":"stopped-reply-key",
        "workspace":{"id":wid,"rootRef":format!("local:{}",root.display()),"conversationId":cid},
        "goal":"Synthetic prompt","acceptedPrompt":"Synthetic prompt",
        "engine":{"selectedModelId":"fixture-model","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"fixture-model","harnessId":"claude-code"}}})).unwrap().run_id;
    runtime.request_tool(&ctx, &run, &json!({"toolCallId":"reply-tool","capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"Synthetic prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"fixture-model","harnessId":"claude-code"}}})).unwrap();
    runtime.execute(&ctx, &run).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while !runtime.store.read_run(&run).unwrap().iter().any(|event| event.to_string().contains(PART)) {
        assert!(std::time::Instant::now() < deadline, "the fixture reply was not journaled");
        std::thread::park_timeout(std::time::Duration::from_millis(5));
    }
    runtime.cancel(&ctx, &run, "user").unwrap();
    let settled = wait_settled(&runtime, &ctx, &run);
    assert_eq!(settled.transcript_projection_error.as_deref(), Some("fixture_transcript_interrupted"));
    assert_eq!(runtime.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "cancelled");
    let events = runtime.store.read_run_full(&run).unwrap();
    let stopped_at = events.iter().find(|event| event["kind"] == "run.cancel.requested").and_then(|event| event["ts"].as_str().map(str::to_owned));
    assert!(replies().is_empty());
    drop(runtime);

    // The first attempt after the restart fails too, and is made again.
    write_fault.store(true, std::sync::atomic::Ordering::SeqCst);
    for restart in 1..=2 {
        let reopened = open(false);
        for _ in 0..2 {
            reopened.recover_finished_run_replies_at_startup(&ctx, None);
        }
        let rows = replies();
        assert_eq!(rows.len(), 1, "the stopped reply after restart {restart}");
        assert_eq!(rows[0].id, format!("desktop-run-assistant:{run}"));
        assert_eq!(rows[0].body.to_utf8_lossy(), PART);
        assert_eq!(Some(rows[0].created_at.as_str()), stopped_at.as_deref(), "it stays above what was written after the Stop");
        assert_eq!(reopened.store.read_run_full(&run).unwrap(), events, "only the row is written");
    }
    messages::remove_runs(&transcript, wid, &cid, &[run.clone()]).unwrap();
    open(false).recover_finished_run_replies_at_startup(&ctx, None);
    assert!(replies().is_empty(), "a removed reply does not come back");
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
}

/// SOL-24n 0014 (drum-14 on 1.1.74.15): the owner's message steered into a
/// running turn (here a turn an agent's report opened) is the owner's bubble
/// on every read. Before, the steer row carried the run's id and the store,
/// which keeps one user row per run, dropped it for the run's own prompt.
#[test]
fn steered_message_stays_its_own_user_row_beside_the_run_prompt() {
    let parent = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let tmp = tempfile::tempdir_in(parent).unwrap();
    let now = "2026-11-24T14:07:00.000Z";
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: tmp.path().join("projects"),
        profile_dir: tmp.path().join("profile"),
        home_dir: tmp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "fixture-user".into(),
        now: now.into(),
        authorization: None,
    };
    let made = codevalanche_projects::registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"Steer row regression"})).unwrap();
    let wid = made["workspace"]["id"].as_str().unwrap().to_owned();
    let root = std::path::PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
    let store = Context::new(projects.clone());
    let cid = conversations::create(&store, &wid, &json!({})).unwrap()["id"].as_str().unwrap().to_owned();
    let ctx = AgentContext { projects, request_id: "request-steer-row".into(), now: now.into() };
    let scope = Conversations { root }.read_scope(&ctx, &wid, Some(&cid), None).unwrap();
    let run = "run_missions_4c5c6455ad54e0bbbf76af795f100d82";
    let write = |id: String, text: &str, at: &str| TranscriptWrite {
        scope: scope.clone(), run_id: run.into(), message_id: id, role: "user".into(), text: text.into(),
        created_at: at.into(), metadata: json!({"title":"Prompt","modelId":"fixture-model"}),
    };
    transcript_adapter::persist(&ctx, &write(format!("desktop-run-user:{run}"), "From an agent: the report.", "2026-11-24T14:06:38.117Z")).unwrap();
    transcript_adapter::persist(&ctx, &write(format!("desktop-run-steer:{run}:s1"), "Start exactly one agent now. AGENT_2_GATA", "2026-11-24T14:07:05.543Z")).unwrap();
    transcript_adapter::persist(&ctx, &write(format!("desktop-run-steer:{run}:s2"), "And one more thing.", "2026-11-24T14:07:09.000Z")).unwrap();
    // A repeated write (a retry) stays one row.
    transcript_adapter::persist(&ctx, &write(format!("desktop-run-steer:{run}:s1"), "Start exactly one agent now. AGENT_2_GATA", "2026-11-24T14:07:05.543Z")).unwrap();
    for read in [store, Context::new(ctx.projects.clone())] {
        let rows = messages::list(&read, &wid, &cid).unwrap();
        let ids = rows.iter().map(|m| m.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids.len(), 3, "{ids:?}");
        let prompt = rows.iter().find(|m| m.id == format!("desktop-run-user:{run}")).unwrap();
        assert_eq!(prompt.run_id.as_deref(), Some(run));
        assert!(messages::canonical(prompt));
        let steer = rows.iter().find(|m| m.id == format!("desktop-run-steer:{run}:s1")).unwrap();
        assert_eq!(steer.role, "user");
        assert_eq!(steer.run_id, None, "the run is in the id, never on the row");
        assert_eq!(steer.body.to_string(), "Start exactly one agent now. AGENT_2_GATA");
        let source: projection::SourceSnapshot = serde_json::from_value(json!({"activity":{"entries":[]},"agentLoops":{"runs":[]},"assistantHistory":{"turns":[]},"readiness":null,"canonicalEvidence":null})).unwrap();
        let entries = projection::assemble(&wid, &read.projects.tenant_id, &cid, &rows, &source).unwrap();
        let users = entries.iter().filter(|e| e.kind == "user").map(|e| e.body.to_string()).collect::<Vec<_>>();
        assert!(users.contains(&"Start exactly one agent now. AGENT_2_GATA".to_owned()), "{users:?}");
        assert!(users.contains(&"And one more thing.".to_owned()), "{users:?}");
    }
}
