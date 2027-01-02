//! T022: a completed native answer survives an unavailable turn diff. The real
//! runtime and validator run; only the actor/artifact external ports are fixtures.
include!("support/run_runtime.rs");

struct NoticeAi(Arc<dyn NativeAiPort>);
impl NativeAiPort for NoticeAi {
    fn metadata(&self, ctx: &AgentContext, query: &MetadataQuery) -> AgentResult<ModelFacts> { self.0.metadata(ctx, query) }
    fn acquire(&self, ctx: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        if let Some(notice) = &request.notice { notice("fixture provider ready"); }
        self.0.acquire(ctx, request)
    }
}

struct AnsweredActor { failed: bool }
impl ActorFactory for AnsweredActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let failed = self.failed;
        std::thread::spawn(move || {
            resources.sink.commit(json!({"kind":"stdout","text":json!({"format":"codevalanche.assistant_delta.v1","text":"Fixture completed answer"}).to_string()})).unwrap();
            done.send(ActorCompletion {
                closure_confirmed: true, answered_at_stop: false,
                failure: failed.then(|| "fixture_actor_failed".into()),
            }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

struct UnavailableDiff;
impl NativeRunArtifacts for UnavailableDiff {
    fn undo_blocked_by_overlap(&self, id: &str) -> bool { id == "run_held" }
    fn observe_retained_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Option<Value>> { Ok(None) }
    fn close_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Value> {
        Ok(json!({"baselineCaptured":false}))
    }
    fn read_diff(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Value> {
        Err(AgentError::new(503, "native_run_diff_unavailable", "fixture snapshot unavailable"))
    }
    fn read_mutation_evidence(&self, _: &AgentContext, _: &RunScope, _: &str, diff: &Value) -> AgentResult<MutationEvidence> {
        assert_eq!(diff["unavailable"], true);
        Ok(MutationEvidence { undo_preimage: None, workspace_mutation_audit: None })
    }
}

/// The fixture's only run, once it has ended.
fn settled(rt: &NativeRuntime) -> Value {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let state = rt.store.list_runs().unwrap().remove(0);
        if ["finished", "failed", "cancelled"].contains(&state["status"].as_str().unwrap_or("")) { return state; }
        assert!(std::time::Instant::now() < deadline, "fixture turn did not finish");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}
fn completed(failed: bool) -> (tempfile::TempDir, Arc<NativeRuntime>, String, Vec<Value>, Value) {
    let (temp, mut rt, ctx, run, _) = execution_fixture(Arc::new(AnsweredActor { failed }), false);
    assert!(!temp.path().join(".git").exists(), "the fixture is an ordinary non-Git workspace");
    let runtime = Arc::get_mut(&mut rt).expect("single fixture runtime owner");
    runtime.services.artifacts = Arc::new(UnavailableDiff);
    runtime.services.ai = Arc::new(NoticeAi(runtime.services.ai.clone()));
    rt.execute(&ctx, &run).unwrap();
    let state = settled(&rt);
    let events = rt.store.read_run(&run).unwrap();
    (temp, rt, run, events, state)
}

#[test]
fn only_a_confirmed_overlap_marks_the_terminal_event() {
    let (temp, mut rt, ctx, _, _) = execution_fixture(Arc::new(CompletedActor), false);
    Arc::get_mut(&mut rt).unwrap().services.artifacts = Arc::new(UnavailableDiff);
    for id in ["run_no_copy", "run_held"] {
        rt.admit_owner(&ctx, &json!({
            "action":"start_run", "serverRunId":id, "admissionKey":id, "acceptedPrompt":"Synthetic",
            "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":id}
        })).unwrap();
        // The API caller cannot supply the evidence or suppress the native refusal.
        rt.api_action(&ctx, id, &json!({"action":"finish_run","undoBlockedByOverlap":id != "run_held"})).unwrap();
        let events = rt.store.read_run(id).unwrap();
        let terminal = events.last().unwrap();
        assert_eq!(terminal["kind"], "run.finished");
        assert_eq!(terminal["payload"].get("undoBlockedByOverlap"), (id == "run_held").then_some(&Value::Bool(true)));
        assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"], true);
        let summaries = rt.store.run_summary_scopes().unwrap();
        let summary = summaries.iter().find(|row| row["runId"] == id).unwrap();
        assert_eq!(summary.get("undoBlockedByOverlap"), terminal["payload"].get("undoBlockedByOverlap"));
    }
}

/// Another turn held the folder. The agent's real frames go through the runtime.
struct HeldActor { wrote: Option<Value> }
impl ActorFactory for HeldActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let wrote = self.wrote.clone();
        std::thread::spawn(move || {
            let mut blocks = vec![json!({"type":"text","text":"Fixture completed answer"})];
            blocks.extend(wrote);
            for block in blocks {
                let frame = json!({"type":"assistant","parent_tool_use_id":null,"message":{"content":[block]}});
                resources.sink.commit(json!({"kind":"evidence","entry":{"kind":"stream_json","content":frame.to_string()}})).unwrap();
            }
            resources.sink.commit(json!({"kind":"stdout","text":json!({"format":"codevalanche.assistant_delta.v1","text":"Fixture completed answer"}).to_string()})).unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

struct AlwaysHeld;
impl NativeRunArtifacts for AlwaysHeld {
    fn undo_blocked_by_overlap(&self, _: &str) -> bool { true }
    fn observe_retained_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Option<Value>> { Ok(None) }
    fn close_write_safety(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Value> { UnavailableDiff.close_write_safety(a, b, c) }
    fn read_diff(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Value> { UnavailableDiff.read_diff(a, b, c) }
    fn read_mutation_evidence(&self, a: &AgentContext, b: &RunScope, c: &str, d: &Value) -> AgentResult<MutationEvidence> { UnavailableDiff.read_mutation_evidence(a, b, c, d) }
}

#[test]
fn an_answer_in_words_carries_no_shared_folder_note() {
    for wrote in [false, true] {
        let write = wrote.then(|| json!({"type":"tool_use","id":"t1","name":"Write","input":{}}));
        let (_temp, mut rt, ctx, run, _) = execution_fixture(Arc::new(HeldActor { wrote: write }), false);
        Arc::get_mut(&mut rt).unwrap().services.artifacts = Arc::new(AlwaysHeld);
        rt.execute(&ctx, &run).unwrap();
        settled(&rt);
        let terminal = rt.store.read_run(&run).unwrap().into_iter().rfind(|event| event["kind"].as_str().unwrap().starts_with("run.fin")).unwrap();
        assert_eq!(terminal["payload"].get("undoBlockedByOverlap"), wrote.then_some(&Value::Bool(true)));
    }
}

/// The folder's snapshot was not taken in time.
struct NoSnapshot;
impl NativeRunArtifacts for NoSnapshot {
    fn undo_snapshot_missing(&self, _: &str) -> bool { true }
    fn observe_retained_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Option<Value>> { Ok(None) }
    fn close_write_safety(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Value> { UnavailableDiff.close_write_safety(a, b, c) }
    fn read_diff(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Value> { UnavailableDiff.read_diff(a, b, c) }
    fn read_mutation_evidence(&self, a: &AgentContext, b: &RunScope, c: &str, d: &Value) -> AgentResult<MutationEvidence> { UnavailableDiff.read_mutation_evidence(a, b, c, d) }
}

/// Every file the turn may have changed counts, not only those of a command: an agent that
/// wrote a file with its own tool has no Undo either.
#[test]
fn a_turn_without_a_snapshot_records_why_its_changes_cannot_be_undone() {
    struct NotBegun;
    impl NativeRunArtifacts for NotBegun {
        fn undo_snapshot_not_begun(&self, _: &str) -> bool { true }
        fn observe_retained_write_safety(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Option<Value>> { NoSnapshot.observe_retained_write_safety(a, b, c) }
        fn close_write_safety(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Value> { NoSnapshot.close_write_safety(a, b, c) }
        fn read_diff(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Value> { NoSnapshot.read_diff(a, b, c) }
        fn read_mutation_evidence(&self, a: &AgentContext, b: &RunScope, c: &str, d: &Value) -> AgentResult<MutationEvidence> { NoSnapshot.read_mutation_evidence(a, b, c, d) }
    }
    struct GoingOn(bool, Arc<std::sync::atomic::AtomicBool>);
    impl NativeRunArtifacts for GoingOn {
        fn undo_copies_going_on(&self, _: &str) -> Option<bool> { Some(self.0) }
        fn undo_copies_told(&self, _: &str) { self.1.store(true, std::sync::atomic::Ordering::SeqCst); }
        fn observe_retained_write_safety(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Option<Value>> { NoSnapshot.observe_retained_write_safety(a, b, c) }
        fn close_write_safety(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Value> { NoSnapshot.close_write_safety(a, b, c) }
        fn read_diff(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Value> { NoSnapshot.read_diff(a, b, c) }
        fn read_mutation_evidence(&self, a: &AgentContext, b: &RunScope, c: &str, d: &Value) -> AgentResult<MutationEvidence> { NoSnapshot.read_mutation_evidence(a, b, c, d) }
    }
    let tool = |name: &str, input: Value| Some(json!({"type":"tool_use","id":"t1","name":name,"input":input}));
    for (wrote, told) in [
        (None, false),
        (tool("Read", json!({"file_path":"a.txt"})), false),
        (tool("Bash", json!({"command":"git status"})), false),
        (tool("Bash", json!({"command":"node change.mjs"})), true),
        (tool("Write", json!({"file_path":"a.txt","content":"a"})), true),
        (tool("Edit", json!({"file_path":"a.txt","old_string":"a","new_string":"b"})), true),
    ] {
        let marked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        for (artifacts, hint) in [(Arc::new(NoSnapshot) as Arc<dyn NativeRunArtifacts>, "undoCopyLate"), (Arc::new(NotBegun), "undoCopyNone"),
            (Arc::new(GoingOn(true, marked.clone())), "undoCopyPending"), (Arc::new(GoingOn(false, Arc::default())), "undoCopyWaiting")] {
            let (_temp, mut rt, ctx, run, _) = execution_fixture(Arc::new(HeldActor { wrote: wrote.clone() }), false);
            Arc::get_mut(&mut rt).unwrap().services.artifacts = artifacts;
            rt.execute(&ctx, &run).unwrap();
            settled(&rt);
            let events = rt.store.read_run(&run).unwrap();
            let terminal = events.iter().rfind(|event| event["kind"].as_str().unwrap().starts_with("run.fin")).unwrap();
            let summary = rt.store.run_summary_scopes().unwrap().into_iter().find(|row| row["runId"] == run).unwrap();
            for name in ["undoCopyLate", "undoCopyNone", "undoCopyPending", "undoCopyWaiting"] {
                let expected = (told && name == hint).then_some(&Value::Bool(true));
                assert_eq!(terminal["payload"].get(name), expected, "{wrote:?}");
                assert_eq!(summary.get(name), expected, "{wrote:?}");
            }
            assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"], true);
        }
        // A turn that changed nothing said nothing: the next one tells it.
        assert_eq!(marked.load(std::sync::atomic::Ordering::SeqCst), told, "{wrote:?}");
    }
}

#[test]
fn a_turn_without_a_snapshot_records_that_its_commands_cannot_be_undone() {
    let bash = |command: &str| Some(json!({"type":"tool_use","id":"t1","name":"Bash","input":{"command":command}}));
    for (wrote, told) in [(None, false), (bash("git status"), false), (bash("node change.mjs"), true)] {
        let (_temp, mut rt, ctx, run, _) = execution_fixture(Arc::new(HeldActor { wrote }), false);
        Arc::get_mut(&mut rt).unwrap().services.artifacts = Arc::new(NoSnapshot);
        rt.execute(&ctx, &run).unwrap();
        settled(&rt);
        let events = rt.store.read_run(&run).unwrap();
        let terminal = events.iter().rfind(|event| event["kind"].as_str().unwrap().starts_with("run.fin")).unwrap();
        assert_eq!(terminal["payload"].get("commandsWithoutUndo"), told.then_some(&Value::Bool(true)));
        assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"], true);
        let summary = rt.store.run_summary_scopes().unwrap().into_iter().find(|row| row["runId"] == run).unwrap();
        assert_eq!(summary.get("commandsWithoutUndo"), terminal["payload"].get("commandsWithoutUndo"));
    }
}

#[test]
fn t022_completed_answer_keeps_unavailable_diff_and_request_bound_diagnostic() {
    let (_temp, _rt, _run, events, state) = completed(false);
    if state["status"] == "failed" {
        let error = &events.iter().find(|e| e["kind"] == "tool.failed").unwrap()["payload"]["error"];
        assert_eq!(error["code"], "invalid_codevalanche_agent_event_log");
        assert!(error["message"].as_str().unwrap().contains("evidence_without_tool_request:"));
    }
    assert_eq!(state["status"], "finished", "a missing diff must not replace a successful actor outcome");
    let request = &events.iter().find(|e|e["kind"] == "tool.requested").unwrap()["payload"];
    let diagnostic = &events.iter().find(|e|e["kind"] == "evidence.added" && e["payload"]["kind"] == "diagnostic").expect("diff read refusal must remain visible as evidence")["payload"];
    for field in ["toolCallId", "capabilityId", "providerId"] {
        assert_eq!(diagnostic[field], request[field], "diagnostic must bind the exact existing request");
    }
    let output = &events.iter().find(|e|e["kind"] == "tool.resolved").unwrap()["payload"]["output"];
    assert_eq!(output["assistantMessage"], "Fixture completed answer");
    assert_eq!(output["diffArtifact"]["unavailable"], true);
    assert!(output.get("undoPreimage").is_none());
    assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"], true);
}

#[test]
fn t022_failed_actor_remains_failed_instead_of_being_relabelled_successful() {
    let (_temp, _rt, _run, events, state) = completed(true);
    assert_eq!(state["status"], "failed");
    assert!(!events.iter().any(|e|e["kind"] == "tool.resolved"));
    let failed = events.iter().find(|e|e["kind"] == "tool.failed").unwrap();
    assert_eq!(failed["payload"]["error"]["code"], "fixture_actor_failed");
    assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"], true);
}

struct ParkedAnswer;
impl ActorFactory for ParkedAnswer {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            inbox.set_retained(true);
            let outcome = resources.sink.commit(json!({"kind":"actor_parked","taskCount":0,
                "answer":"Fixture completed answer","answerComplete":true,"result":{"liveTasks":[]}}));
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false,
                failure: outcome.err().map(|error|error.code) }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}
struct ActiveTurnDiff {
    workspace: std::path::PathBuf,
    state: std::path::PathBuf,
    turn: String,
    refused_active: std::sync::atomic::AtomicBool,
    closure_called: std::sync::atomic::AtomicBool,
}
impl NativeRunArtifacts for ActiveTurnDiff {
    fn observe_retained_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Option<Value>> { Ok(None) }
    fn close_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Value> {
        self.closure_called.store(true,std::sync::atomic::Ordering::SeqCst);
        let turns=codevalanche_fs_journal::turn::TurnStore::open(&self.workspace,&self.state).unwrap();
        turns.finish(&self.turn,2).unwrap();
        Ok(json!({"baselineCaptured":false}))
    }
    fn read_diff(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Value> {
        let turns=codevalanche_fs_journal::turn::TurnStore::open(&self.workspace,&self.state).unwrap();
        let failure=turns.change_contents(&self.turn,8*1024*1024).unwrap_err();
        assert_eq!(failure.detail,"only completed turns have change contents");
        self.refused_active.store(true,std::sync::atomic::Ordering::SeqCst);
        Err(AgentError::new(503,"native_run_diff_unavailable","the native turn snapshot could not be read"))
    }
    fn read_mutation_evidence(&self, _: &AgentContext, _: &RunScope, _: &str, diff: &Value) -> AgentResult<MutationEvidence> {
        assert_eq!(diff["unavailable"],true);
        Ok(MutationEvidence {undo_preimage:None,workspace_mutation_audit:None})
    }
}
#[test]
fn t022_parked_answer_survives_real_active_non_git_turn_diff_refusal() {
    let (temp,mut rt,ctx,run,_)=execution_fixture(Arc::new(ParkedAnswer),false);
    let workspace=temp.path().join("project");
    let state=temp.path().join("turn-state");
    std::fs::create_dir_all(&workspace).unwrap();
    assert!(!workspace.join(".git").exists());
    let turn=codevalanche_agent_runtime::workspace::turns::turn_id(&run);
    let turns=codevalanche_fs_journal::turn::TurnStore::open(&workspace,&state).unwrap();
    turns.begin(&turn,1).unwrap();
    std::fs::write(workspace.join("a.txt"),b"fixture exact bytes\n").unwrap();
    let artifacts=Arc::new(ActiveTurnDiff{workspace,state,turn,
        refused_active:false.into(),closure_called:false.into()});
    let runtime=Arc::get_mut(&mut rt).unwrap();
    runtime.services.artifacts=artifacts.clone();
    runtime.services.ai=Arc::new(NoticeAi(runtime.services.ai.clone()));
    rt.execute(&ctx,&run).unwrap();
    let deadline=std::time::Instant::now()+std::time::Duration::from_secs(5);
    let state=loop {
        let state=rt.store.list_runs().unwrap().remove(0);
        if ["finished","failed"].contains(&state["status"].as_str().unwrap_or("")){break state;}
        assert!(std::time::Instant::now()<deadline);
        std::thread::sleep(std::time::Duration::from_millis(5));
    };
    // The diff is asked for once the answer is published, not before.
    while !artifacts.refused_active.load(std::sync::atomic::Ordering::SeqCst) {
        assert!(std::time::Instant::now()<deadline);
        std::thread::park_timeout(std::time::Duration::from_millis(5));
    }
    assert_eq!(state["status"],"finished","active real turn diff is unavailable, not an actor failure");
    assert!(!artifacts.closure_called.load(std::sync::atomic::Ordering::SeqCst),"a retained writer must not be reported closed");
    assert_eq!(turns.list().unwrap()[0].status,codevalanche_fs_journal::turn::TurnStatus::Active);
    let events=rt.store.read_run(&run).unwrap();
    let output=&events.iter().find(|e|e["kind"]=="tool.resolved").unwrap()["payload"]["output"];
    assert_eq!(output["assistantMessage"],"Fixture completed answer");
    assert_eq!(output["diffArtifact"]["unavailable"],true);
    assert!(output.get("workspaceWriteSafety").is_none());
    assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"],true);
}

/// A kept process's turn can be read only once settled, after the answer.
struct SealedLate(Arc<Mutex<Vec<String>>>);
impl NativeRunArtifacts for SealedLate {
    fn observe_retained_write_safety(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Option<Value>> { Ok(None) }
    fn close_write_safety(&self, a: &AgentContext, b: &RunScope, c: &str) -> AgentResult<Value> { UnavailableDiff.close_write_safety(a, b, c) }
    fn kept_turn_captured(&self, _: &AgentContext, _: &RunScope, _: &str) { self.0.lock().unwrap().push("sealed".into()); }
    fn read_diff(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Value> {
        self.0.lock().unwrap().push("diff".into());
        Ok(json!({"artifactId":"diff_external_agent","format":"unified_diff","content":"+late"}))
    }
    fn read_kept_diff(&self, a: &AgentContext, b: &RunScope, c: &str) -> Option<Value> { self.read_diff(a, b, c).ok() }
    fn read_mutation_evidence(&self, _: &AgentContext, _: &RunScope, _: &str, diff: &Value) -> AgentResult<MutationEvidence> {
        assert_eq!(diff["content"], "+late");
        self.0.lock().unwrap().push("evidence".into());
        Ok(MutationEvidence { undo_preimage: None, workspace_mutation_audit: None })
    }
}

#[test]
fn a_kept_turn_is_published_before_its_diff_and_read_with_it() {
    use codevalanche_agent_runtime::http::{runs::service::RunsService, AgentRequest, RequestLease};
    struct NoLease;
    impl RequestLease for NoLease { fn assert_current(&self) -> AgentResult<()> { Ok(()) } }
    let (_temp, mut rt, ctx, run, log) = execution_fixture(Arc::new(ParkedActor), false);
    Arc::get_mut(&mut rt).unwrap().services.artifacts = Arc::new(SealedLate(log.clone()));
    rt.execute(&ctx, &run).unwrap();
    wait_settled(&rt, &ctx, &run);
    let order: Vec<String> = log.lock().unwrap().iter()
        .filter(|entry| entry.starts_with("body:assistant") || ["sealed", "diff", "evidence"].contains(&entry.as_str())).cloned().collect();
    assert_eq!(order, ["body:assistant:Completed while background stays live", "sealed", "diff", "evidence"]);
    let journaled = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    assert_eq!((&journaled["status"], &journaled["toolCalls"][0]["output"]["diffArtifact"]["unavailable"]), (&json!("finished"), &json!(true)));
    let answer = RunsService::new(rt.clone()).dispatch(&ctx, &AgentRequest {
        method: "GET".into(), path: format!("/api/codevalanche-desktop/agent/runs/{run}"), query: Default::default(),
        query_pairs: vec![], headers: Default::default(), body: codevalanche_agent_runtime::workspace::BodyState::Absent, cancelled: Default::default(),
    }, &NoLease).unwrap();
    let body: Value = serde_json::from_slice(&answer.body).unwrap();
    assert_eq!(body["state"]["toolCalls"][0]["output"]["diffArtifact"]["content"], "+late", "{body}");
    rt.revoke(&run).unwrap();
}
