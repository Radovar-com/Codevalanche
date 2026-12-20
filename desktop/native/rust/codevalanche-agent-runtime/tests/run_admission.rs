include!("support/run_runtime.rs");
#[test]
fn trusted_admission_persists_prompt_and_replays_exact_start_without_second_reservation() {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let tmp = tempfile::tempdir_in(root).unwrap();
    let log = Arc::new(Mutex::new(Vec::new()));
    let owners = Arc::new(Owners {
        log: log.clone(),
        root: tmp.path().into(),
    });
    let now = "2026-10-28T13:00:00.000Z";
    let store = RuntimeStore::open(JournalConfig {
        root_dir: tmp.path().join("events"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let rt = NativeRuntime::new(
        store.clone(),
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(
                owners.clone(),
            )),
            quota: Arc::new(quota::QuotaService::new(owners.clone())),
            effects: owners.clone(),
            artifacts: owners.clone(),
            ai: owners.clone(),
            host: owners.clone(),
            conversations: owners.clone(),
            queue: owners.clone(),
            plans: owners.clone(),
            actors: Arc::new(NativeActors),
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
    );
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: tmp.path().into(),
            profile_dir: tmp.path().into(),
            home_dir: tmp.path().into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: "request_fixture".into(),
        now: now.into(),
    };
    let action = json!({"action":"start_run","admissionKey":"same","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",tmp.path().display()),"conversationId":"conversation_fixture"},"actor":{"id":"attacker","kind":"local_user"},"goal":"Do work","permissionSnapshot":[]});
    let admitted = rt.admit(&ctx, &action).unwrap();
    assert_eq!(admitted.run_id, "run_native_identity");
    let mut later = ctx.clone();
    later.now = "2026-10-29T15:00:00.000Z".into();
    let second = rt.admit(&later, &action).unwrap();
    assert_eq!(admitted.run_id, second.run_id);
    assert!(second.replayed);
    assert!(
        log.lock()
            .unwrap()
            .iter()
            .filter(|line| line.starts_with("at:user:"))
            .all(|line| line == &format!("at:user:{now}")),
        "admission retry must retain run.started prompt timestamp"
    );
    let events = store.read_run(&admitted.run_id).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["payload"]["actor"]["id"], "fixture-user");
    assert_eq!(
        log.lock()
            .unwrap()
            .iter()
            .filter(|s| s.as_str() == "reserve")
            .count(),
        1
    );
    assert!(log
        .lock()
        .unwrap()
        .iter()
        .any(|s| s == &format!("persist:user:desktop-run-user:{}", admitted.run_id)));
    let requested=rt.request_tool(&ctx,&admitted.run_id,&json!({"toolCallId":"tool_fixture","capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Do work"}})).unwrap();
    assert_eq!(
        requested.try_value().unwrap()["toolCalls"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    rt.cancel(&ctx, &admitted.run_id, "user").unwrap();
    assert_eq!(
        rt.state(&ctx, &admitted.run_id)
            .unwrap()
            .try_value()
            .unwrap()["status"],
        "cancelled"
    );
    let mut changed = action.clone();
    changed["goal"] = json!("Changed");
    assert_eq!(
        rt.admit(&ctx, &changed).err().unwrap().code,
        "start_request_conflict"
    );
}

#[test]
fn execution_publishes_answer_only_after_writer_and_transcript_ack() {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let tmp = tempfile::tempdir_in(root).unwrap();
    let log = Arc::new(Mutex::new(Vec::new()));
    let owners = Arc::new(Owners {
        log: log.clone(),
        root: tmp.path().into(),
    });
    let now = "2026-10-28T13:00:00.000Z";
    let store = RuntimeStore::open(JournalConfig {
        root_dir: tmp.path().join("events"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let rt = NativeRuntime::new(
        store.clone(),
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(
                owners.clone(),
            )),
            quota: Arc::new(quota::QuotaService::new(owners.clone())),
            effects: owners.clone(),
            artifacts: owners.clone(),
            ai: owners.clone(),
            host: owners.clone(),
            conversations: owners.clone(),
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
    );
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: tmp.path().into(),
            profile_dir: tmp.path().into(),
            home_dir: tmp.path().into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: "request_fixture".into(),
        now: now.into(),
    };
    let admission=rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",tmp.path().display()),"conversationId":"conversation_fixture"},"goal":"Do work"})).unwrap();
    rt.request_tool(&ctx,&admission.run_id,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Do work","pickedChoice":{"connectionId":"fixture-connection","driverId":"opaque-driver","modelId":"arbitrary-model","harnessId":"opaque-harness"}}})).unwrap();
    rt.execute(&ctx, &admission.run_id).unwrap();
    let start = std::time::Instant::now();
    loop {
        let status = rt.execution_status(&ctx, &admission.run_id).unwrap();
        if !status.running {
            assert!(status.publication_error.is_none(), "{:?}", status);
            break;
        }
        assert!(
            start.elapsed().as_secs() < 10,
            "status={status:?}; trace={:?}; events={:?}",
            log.lock().unwrap(),
            store
                .read_run(&admission.run_id)
                .unwrap()
                .iter()
                .map(|e| e["kind"].clone())
                .collect::<Vec<_>>()
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let events = store.read_run(&admission.run_id).unwrap();
    assert_eq!(events.last().unwrap()["kind"], "run.finished");
    assert_eq!(
        events
            .iter()
            .map(|e| e["kind"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![
            "run.started",
            "tool.requested",
            "tool.started",
            "tool.provider_entered",
            "tool.stdout",
            "tool.exited",
            "tool.resolved",
            "external_diff.decided",
            "run.finished"
        ]
    );
    assert!(log.lock().unwrap().iter().any(|s| s
        == &format!(
            "persist:assistant:desktop-run-assistant:{}",
            admission.run_id
        )));
}

#[test]
fn parked_answer_publishes_but_keeps_physical_owner_until_retirement() {
    let (_temp, rt, ctx, run, log) = execution_fixture(Arc::new(ParkedActor), false);
    rt.execute(&ctx, &run).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.retained);
    assert!(status.publication_error.is_none());
    assert_eq!(
        rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"],
        "finished"
    );
    assert!(log
        .lock()
        .unwrap()
        .iter()
        .any(|s| s == "body:user:Visible accepted prompt"));
    assert!(log
        .lock()
        .unwrap()
        .iter()
        .any(|s| s == "body:assistant:Completed while background stays live"));
    rt.cancel(&ctx, &run, "user").unwrap();
    assert!(
        rt.execution_status(&ctx, &run).unwrap().retained,
        "answered Stop must preserve retained work"
    );
    rt.revoke(&run).unwrap();
    let started = std::time::Instant::now();
    while rt.execution_status(&ctx, &run).unwrap().retained {
        assert!(started.elapsed().as_secs() < 10);
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}
// The native owner has requested retirement, but physical closure is not yet
// proven. Keep that proof behind a channel so the foreground assertion cannot
// race the completion owner's cleanup of the installed actor.
struct StoppedActorWithClosureGate(Mutex<Option<std::sync::mpsc::Receiver<()>>>);
impl ActorFactory for StoppedActorWithClosureGate {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        inbox.set_retained(true);
        let gate = self.0.lock().unwrap().take().unwrap();
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let until = std::time::Instant::now();
            while !inbox.stop_requested() {
                assert!(
                    until.elapsed().as_secs() < 3,
                    "installed actor must observe Stop"
                );
                std::thread::yield_now();
            }
            resources
                .sink
                .result(ActorResult {
                    identity: None,
                    answer: "Partial answer".into(),
                    outcome: ActorOutcome::Stopped,
                    usage: None,
                    context: None,
                })
                .unwrap();
            resources.sink.commit(json!({"kind":"actor_parked","taskCount":1,"answer":"Partial answer","answerComplete":false,"result":{"liveTasks":[{"id":"background-one","description":"fixture task"}]}})).unwrap();
            gate.recv_timeout(std::time::Duration::from_secs(3))
                .expect("test releases physical closure after its foreground assertion");
            assert!(
                inbox.retire_requested(),
                "Stop/revoke requests service retirement before closure is acknowledged"
            );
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
#[test]
fn stopped_foreground_settles_without_claiming_retained_background_closed() {
    let (release_closure, closure_gate) = std::sync::mpsc::channel();
    let (_temp, rt, ctx, run, log) = execution_fixture(
        Arc::new(StoppedActorWithClosureGate(Mutex::new(Some(closure_gate)))),
        false,
    );
    rt.execute(&ctx, &run).unwrap();
    let started = std::time::Instant::now();
    while !rt.execution_status(&ctx, &run).unwrap().retained {
        assert!(
            started.elapsed().as_secs() < 3,
            "actual retained actor must be installed"
        );
        std::thread::yield_now();
    }
    rt.cancel(&ctx, &run, "user").unwrap();
    let settled = wait_settled(&rt, &ctx, &run);
    assert!(settled.retained);
    assert!(settled.publication_error.is_none(), "{settled:?}");
    assert_eq!(
        rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"],
        "cancelled"
    );
    assert!(log
        .lock()
        .unwrap()
        .iter()
        .any(|s| s == "body:assistant:Partial answer"));
    rt.revoke(&run).unwrap();
    release_closure.send(()).unwrap();
    let until = std::time::Instant::now();
    while rt.execution_status(&ctx, &run).unwrap().retained {
        assert!(
            until.elapsed().as_secs() < 3,
            "the runtime must consume the released closure proof"
        );
        std::thread::yield_now();
    }
}
#[test]
fn terminal_journal_preserves_provider_success_when_transcript_projection_refuses() {
    let oracle:Value=serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/run-transcript-failure-node.json")).unwrap();
    for case in oracle["cases"].as_array().unwrap(){assert_eq!(case["final"]["response"],oracle["response"]);}
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), true);
    rt.execute(&ctx, &run).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_none(),"post-result projection must not discard paid provider success: {status:?}");
    assert_eq!(
        rt.store.read_run(&run).unwrap().last().unwrap()["kind"],
        "run.finished"
    );
}

#[test]
fn deferred_question_resume_journals_once_before_provider_and_keeps_native_identity() {
    let (_temp, rt, ctx, run, log) = execution_fixture(Arc::new(CompletedActor), false);
    let events = rt.store.read_run(&run).unwrap();
    let requested = &events[1]["payload"];
    let tool = requested["toolCallId"].as_str().unwrap();
    codevalanche_agent_runtime::runtime::operations::append_tool(&rt.store,&run,"tool.started",&json!({"toolCallId":tool,"capabilityId":"external_agent.run","providerId":"external-agent"}),&ctx.now,rt.store.owner_id(),requested["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap();
    let f: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/run-domain-node.json"
    ))
    .unwrap();
    let expected = &f["deferredQuestion"]["resumedRequest"]["userQuestionResume"];
    rt.store.append(&run,"user_question.requested",&json!({"requestId":expected["requestId"],"toolCallId":tool,"providerId":"external-agent","questions":expected["questions"],"expiresAt":"2126-10-04T13:00:00.000Z"}),&ctx.now).unwrap();
    rt.question(
        &ctx,
        &run,
        &json!({"requestId":expected["requestId"],"answers":expected["answers"]}),
    )
    .unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_none(), "{status:?}");
    let events = rt.store.read_run(&run).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| e["kind"] == "tool.started")
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| e["kind"] == "user_question.resume_started")
            .count(),
        1
    );
    assert!(log
        .lock()
        .unwrap()
        .iter()
        .any(|s| s == &format!("resume:{expected}")));
}

#[test]
fn policy_approval_precedes_effect_and_denial_settles_requested_tool() {
    for deny in [false, true] {
        let (_temp, rt, ctx, _pending, log) = execution_fixture(Arc::new(CompletedActor), false);
        let original = rt
            .state(&ctx, "run_native_identity")
            .unwrap()
            .try_value()
            .unwrap();
        let run=rt.admit(&ctx,&json!({"action":"start_run","admissionKey":"policy-fixture","serverRunId":"run_policy_fixture","workspace":original["workspace"],"goal":"Write a file"})).unwrap().run_id;
        rt.request_tool(&ctx,&run,&json!({"capabilityId":"fs.write_file","providerId":"fixture","toolInput":{"relativePath":"file.txt","content":"fixture"}})).unwrap();
        rt.execute(&ctx, &run).unwrap();
        let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
        assert_eq!(state["status"], "waiting_approval");
        assert!(!log.lock().unwrap().iter().any(|s| s.starts_with("effect:")));
        let events = rt.store.read_run(&run).unwrap();
        let pending = &events.last().unwrap()["payload"];
        assert_eq!(pending["boundary"], "workspace");
        assert_eq!(pending["riskKey"], "write_file:file.txt");
        rt.approve(&ctx,&run,&json!({"approvalId":pending["approvalId"],"scope":"fs.write","grant":if deny{"deny"}else{"auto"}})).unwrap();
        let status = wait_settled(&rt, &ctx, &run);
        assert!(status.publication_error.is_none(), "{status:?}");
        let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
        assert_eq!(state["status"], if deny { "failed" } else { "running" });
        assert_eq!(
            log.lock()
                .unwrap()
                .iter()
                .filter(|s| s.starts_with("effect:"))
                .count(),
            if deny { 0 } else { 1 }
        );
    }
}
#[test]
fn expired_native_approval_refuses_before_journaling_consent() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let events = rt.store.read_run(&run).unwrap();
    let tool = &events[1]["payload"]["toolCallId"];
    rt.store.append(&run,"approval.requested",&json!({"approvalId":"native-expired","scope":"terminal.exec","toolCallId":tool,"capabilityId":"external_agent.run","providerId":"external-agent","boundary":"run","nativeRequest":{"harnessId":"claude-code","method":"Bash"}}),&ctx.now).unwrap();
    let before = rt.store.read_run(&run).unwrap();
    assert_eq!(
        rt.approve(
            &ctx,
            &run,
            &json!({"approvalId":"native-expired","scope":"terminal.exec","grant":"auto"})
        )
        .err()
        .unwrap()
        .code,
        "native_approval_expired"
    );
    assert_eq!(rt.store.read_run(&run).unwrap(), before);
}
