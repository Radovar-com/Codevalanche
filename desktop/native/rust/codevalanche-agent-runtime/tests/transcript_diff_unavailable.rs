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

fn completed(failed: bool) -> (tempfile::TempDir, Arc<NativeRuntime>, String, Vec<Value>, Value) {
    let (temp, mut rt, ctx, run, _) = execution_fixture(Arc::new(AnsweredActor { failed }), false);
    assert!(!temp.path().join(".git").exists(), "the fixture is an ordinary non-Git workspace");
    let runtime = Arc::get_mut(&mut rt).expect("single fixture runtime owner");
    runtime.services.artifacts = Arc::new(UnavailableDiff);
    runtime.services.ai = Arc::new(NoticeAi(runtime.services.ai.clone()));
    rt.execute(&ctx, &run).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let state = loop {
        let state = rt.store.list_runs().unwrap().remove(0);
        if ["finished", "failed", "cancelled"].contains(&state["status"].as_str().unwrap_or("")) { break state; }
        assert!(std::time::Instant::now() < deadline, "fixture turn did not finish");
        std::thread::sleep(std::time::Duration::from_millis(5));
    };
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
    assert!(artifacts.refused_active.load(std::sync::atomic::Ordering::SeqCst));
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
