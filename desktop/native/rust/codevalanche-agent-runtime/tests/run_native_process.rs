// End-to-end native protocol fixtures, not desktop custody qualification or provider authentication.
include!("run_admission.rs");
#[path = "support/actors.rs"]
mod native_support;
#[path = "support/owned_runtime_services.rs"]
mod owned_runtime_services;
#[path = "support/regression_native.rs"]
mod regression_native;
/// Every event of a run is flushed to the disk before the next one, and the runs of these tests share that disk:
/// on a slow machine several at once do not settle in time. One test after another has it to itself.
fn disk() -> std::sync::MutexGuard<'static, ()> {
    static DISK: Mutex<()> = Mutex::new(());
    DISK.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}
/// Prompt marker: `ProcessOwner` prepares a different Claude launch configuration.
const SECOND_LAUNCH_CONFIGURATION: &str = "[fixture: second launch configuration]";
struct ProcessOwner {
    model: Arc<dyn ModelReservation>,
    runner: Arc<dyn codevalanche_agent_process::HelperRunner>,
    authority: Arc<dyn ActorAuthority>,
    protocol: &'static str,
    transfers: Arc<std::sync::atomic::AtomicUsize>,
}
// Fixture protocol owner only; real desktop custody is separately qualified by
// the UpdateAuthority tests. This counter proves runtime uses the handoff seam.
struct FixtureTransfer {
    authority: Arc<dyn ActorAuthority>,
    count: Arc<std::sync::atomic::AtomicUsize>,
}
impl codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority for FixtureTransfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        self.authority.assert_current()?;
        let guard = self.authority.before_setup().map_err(|_| {
            AgentError::new(409, "fixture_transfer_refused", "fixture_transfer_refused")
        })?;
        self.count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(guard)
    }
}
impl NativeAiPort for ProcessOwner {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        Ok(self.model.facts().clone())
    }
    fn acquire(&self, _: &AgentContext, r: &AcquireModel) -> AgentResult<ModelAdmission> {
        assert_eq!(r.choice, self.model.facts().choice);
        Ok(ModelAdmission::Ready(self.model.clone()))
    }
}
struct ProcessReservation {
    binding: Value,
    runner: Arc<dyn codevalanche_agent_process::HelperRunner>,
    authority: Arc<dyn ActorAuthority>,
}
impl RunReservation for ProcessReservation {
    fn binding(&self) -> Value {
        self.binding.clone()
    }
    fn initial_policy(&self) -> AgentResult<Value> {
        Ok(json!({"permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null}))
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.authority.assert_current()
    }
    fn request_stop(&self, _: bool) -> AgentResult<()> {
        Ok(())
    }
    fn revoke(&self) -> AgentResult<()> {
        Ok(())
    }
    fn actor_authority(&self) -> Arc<dyn ActorAuthority> {
        self.authority.clone()
    }
    fn helper_runner(&self) -> Arc<dyn codevalanche_agent_process::HelperRunner> {
        self.runner.clone()
    }
    fn authorize_effect(&self, _: &str, _: &Value) -> AgentResult<()> {
        self.authority.assert_current()
    }
    fn settle(&self, closed: bool, retained: bool) -> AgentResult<()> {
        assert!(closed || retained);
        Ok(())
    }
}
impl NativeRunHost for ProcessOwner {
    fn retained_handoff(
        &self,
        _: &AgentContext,
        previous: &dyn RunReservation,
        next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>>
    {
        assert_ne!(previous.binding()["runId"], next.binding()["runId"]);
        Ok(Box::new(FixtureTransfer {
            authority: self.authority.clone(),
            count: self.transfers.clone(),
        }))
    }
    fn lock_admission(
        &self,
        _: &AgentContext,
        _: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        Ok(Box::new(Guard))
    }
    fn reserve(
        &self,
        _: &AgentContext,
        r: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        // A start that is still being prepared: it says so and waits for its test.
        if r.scope.conversation_id == "conversation_slow_start" {
            std::fs::write(r.scope.workspace_root.join("start-under-way"), "").unwrap();
            native_support::wait_until(|| r.scope.workspace_root.join("start-may-go-on").exists());
        }
        Ok(Arc::new(ProcessReservation {
            binding: json!({"generation":"11111111-1111-4111-8111-111111111111","operationId":format!("fixture-operation:{}",r.run_id),"journalLogId":"fixture-journal","tenantId":r.scope.tenant_id,"userId":r.scope.actor_id,"origin":"studio","runId":r.run_id,"admissionRequestId":r.admission_request_id,"requestSha256":r.request_sha256,"workspaceId":r.scope.workspace_id,"conversationId":r.scope.conversation_id}),
            runner: self.runner.clone(),
            authority: self.authority.clone(),
        }))
    }
    fn recover(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        Err(AgentError::new(
            409,
            "fixture_recovery_refused",
            "fixture_recovery_refused",
        ))
    }
}
impl ActorPlanOwner for ProcessOwner {
    fn observe_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        _: &codevalanche_agent_runtime::actors::ActorResult,
    ) -> AgentResult<()> {
        Ok(())
    }
    fn prepare(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        if self.protocol == "codex-refuse" {
            // A plan refused after the model was admitted (the run fails on a `?`).
            return Err(AgentError::new(409, "fixture_plan_refused", "fixture_plan_refused"));
        }
        if self.protocol == "codex-node" {
            // COR-R2: a Node app-server (`codex-crash.cjs` in the workspace);
            // a later turn resumes the thread the first turn started.
            let script = self.model.planned_launch(&[])?.cwd.join("codex-crash.cjs");
            let resumed = request.input["prompt"].as_str().is_some_and(|prompt| prompt.contains("Follow-up"));
            return Ok(NativeActorPlan::Codex(codevalanche_agent_runtime::actors::codex::CodexRun {
                startup: Default::default(),
                operation: codevalanche_agent_runtime::actors::codex::CodexOperation::Turn,
                helper: native_support::helper(),
                args: vec![script.to_string_lossy().into_owned()],
                initialize: json!({}),
                thread: if resumed {
                    codevalanche_agent_runtime::actors::codex::ThreadAction::Resume(json!({"threadId":"fixture-thread"}))
                } else {
                    codevalanche_agent_runtime::actors::codex::ThreadAction::Start(json!({}))
                },
                turn: json!({"input":[]}),
                known_secrets: vec![],
                base_time_ms: 0,
                image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)),
                plugin: None,
            }));
        }
        let mut plan = if self.protocol.starts_with("codex") {
            NativeActorPlan::Codex(codevalanche_agent_runtime::actors::codex::CodexRun {
                startup: Default::default(),
                operation: codevalanche_agent_runtime::actors::codex::CodexOperation::Turn,
                helper: native_support::helper(),
                args: vec!["codex".into()],
                initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
                thread: codevalanche_agent_runtime::actors::codex::ThreadAction::Start(
                    if self.protocol.contains("-full") {
                        json!({"model":"fixture-model","permissions":":danger-full-access","approvalPolicy":"never","approvalsReviewer":"user"})
                    } else { json!({"model":"fixture-model"}) },
                ),
                turn: if self.protocol.contains("-full") {
                    // Full uses the same workspace for the guard and the synthetic process.
                    json!({"cwd":self.model.launch_material(&[])?.cwd,"input":[{"type":"text","text":"fixture","text_elements":[]}],"permissions":":danger-full-access","approvalPolicy":"never","approvalsReviewer":"user"})
                } else { json!({"input":[{"type":"text","text":"fixture","text_elements":[]}]}) },
                known_secrets: vec![],
                base_time_ms: 0,
                image_store: Box::new(|| {
                    Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
                }),
                plugin: None,
            })
        } else if self.protocol == "acp" {
            // An ACP-family actor: one process per turn, held after the answer.
            NativeActorPlan::Acp(codevalanche_agent_runtime::actors::acp::AcpRun {
                helper: native_support::helper(),
                args: vec!["acp".into()],
                initialize: json!({"protocolVersion":1}),
                session: json!({"cwd":std::env::temp_dir(),"mcpServers":[]}),
                prompt: json!({"prompt":[{"type":"text","text":"fixture"}]}),
            })
        } else {
            NativeActorPlan::Claude(codevalanche_agent_runtime::actors::claude::ClaudeRun {
                helper: native_support::helper(),
                launch_options: if self.protocol.contains("-full") {
                    json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"],"permissionMode":"bypassPermissions"})
                } else if request.input["prompt"].as_str().is_some_and(|prompt| prompt.contains(SECOND_LAUNCH_CONFIGURATION)) {
                    // A later turn of the same conversation with a different
                    // Claude launch configuration (not reusable by the retained owner).
                    json!({"model":"fixture-model","streamInput":true,"extraArgs":[self.protocol,"--fixture-second-launch-configuration"]})
                } else { json!({"model":"fixture-model","streamInput":true,"extraArgs":[self.protocol]}) },
                collector_options: json!({}),
                initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            })
        };
        if self.protocol.ends_with("-locked") {
            if let NativeActorPlan::Codex(run) = &mut plan {
                let thread = match &run.thread {
                    codevalanche_agent_runtime::actors::codex::ThreadAction::Start(value) => value.clone(),
                    _ => unreachable!(),
                };
                let mut params = thread;
                let mode = match request.input["probePermission"].as_str() {
                    Some("ask") => Some((":read-only", "user")),
                    Some("auto") => Some((":workspace", "auto_review")),
                    _ => None,
                };
                if let Some((permissions, reviewer)) = mode {
                    for value in [&mut params, &mut run.turn] {
                        value["permissions"] = json!(permissions); value["approvalPolicy"] = json!("on-request"); value["approvalsReviewer"] = json!(reviewer);
                    }
                }
                if let Some(text) = request.input["probeInstructions"].as_str() {
                    run.turn["model"] = json!("fixture-model");
                    run.turn["collaborationMode"] = json!({"mode":"default","settings":{"developer_instructions":text}});
                }
                if let Some(value) = request.input["probeLaunch"].as_str() {
                    params["config"]["probe.launch"] = json!(value);
                }
                let locked = request.input["probeResume"] == true || self.model.launch_material(&[])?.environment.get("FN3_FIXTURE_NATIVE_THREAD_LOCK").is_some_and(|path| std::path::Path::new(path).is_file());
                run.thread = if locked {
                    params["threadId"] = json!("fixture-thread");
                    codevalanche_agent_runtime::actors::codex::ThreadAction::Resume(params)
                } else { codevalanche_agent_runtime::actors::codex::ThreadAction::Start(params) };
            }
        }
        Ok(plan)
    }
}
#[test]
fn native_codex_and_claude_run_owner_journals_human_decisions_and_transcripts() {
    let _disk = disk();
    for protocol in ["codex", "codex-late", "claude", "claude-bg"] {
        let temp = native_support::temporary();
        let log = Arc::new(Mutex::new(vec![]));
        let ordinary = Arc::new(Owners {
            log: log.clone(),
            root: temp.path().into(),
        });
        let (runner, _captured, release) = native_support::runner();
        release.send(true).unwrap();
        let mut environment = native_support::environment();
        if protocol == "codex-late" {
            environment.insert("FN3_FIXTURE_STEER_DELAY_MS".into(), "5300".into());
        }
        let resources = native_support::resources_with_environment(
            temp.path(),
            runner,
            Arc::new(native_support::Sink::default()),
            environment,
        );
        let process = Arc::new(ProcessOwner {
            model: resources.model.clone(),
            runner: resources.runner.clone(),
            authority: resources.authority.clone(),
            protocol,
            transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let now = "2026-10-28T13:00:00.000Z";
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let rt = NativeRuntime::new(
            store,
            RuntimeServices {
                materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(
                    ordinary.clone(),
                )),
                quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
                ai: process.clone(),
                host: process.clone(),
                plans: process.clone(),
                actors: Arc::new(NativeActors),
                conversations: ordinary.clone(),
                queue: ordinary.clone(),
                effects: ordinary.clone(),
                artifacts: ordinary.clone(),
                receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                    persistence: receipts::ReceiptStore::open(
                        temp.path(),
                        receipts::ReceiptKey::new(
                            "fixture-secret-never-production-1234567890".into(),
                        )
                        .unwrap(),
                    )
                    .unwrap(),
                }),
            },
            Arc::new(RealClock),
        );
        let ctx = AgentContext {
            projects: codevalanche_projects::ProjectsContext {
                storage_root: temp.path().into(),
                profile_dir: temp.path().into(),
                home_dir: temp.path().into(),
                tenant_id: "tenant_fixture".into(),
                owner_id: "fixture-user".into(),
                now: now.into(),
                authorization: None,
            },
            request_id: "request_native".into(),
            now: now.into(),
        };
        let run=rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"Fixture run"})).unwrap().run_id;
        rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Fixture run","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
        rt.execute(&ctx, &run).unwrap();
        native_support::wait_until(|| {
            rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"] == "waiting_approval"
        });
        let events = rt.store.read_run(&run).unwrap();
        let approval = events
            .iter()
            .find(|e| e["kind"] == "approval.requested")
            .unwrap()["payload"]
            .clone();
        assert_eq!(approval["scope"], "terminal.exec");
        assert_eq!(approval["nativeRequest"]["title"], "Run command");
        assert!(
            approval["nativeRequest"].get("params").is_none(),
            "private native payload must not become public approval metadata"
        );
        if protocol.starts_with("codex") {
            // Separate receipt/identity behavior from the fixture's deliberately
            // queued 100-frame burst (late ACK reconciliation has its own case).
            native_support::wait_until(|| {
                rt.store.read_run(&run).unwrap().iter().any(|e| {
                    e["kind"] == "tool.stdout"
                        && e["payload"]["chunk"]
                            .as_str()
                            .is_some_and(|s| s.contains("pending-99"))
                })
            });
            let steering=rt.steer(&ctx,&run,&json!({"messageId":"fixture-steer","message":"Continue carefully","expectedTurnId":"forged-client-turn"})).unwrap();
            if protocol == "codex-late" {
                assert_eq!(
                    steering["status"], "unknown",
                    "a timeout cannot assert delivery"
                );
                native_support::wait_until(|| {
                    rt.store.read_run(&run).unwrap().iter().any(|e| {
                        e["kind"] == "evidence.added"
                            && e["payload"]["kind"] == "artifact"
                            && e["payload"]["content"].as_str().is_some_and(|s| {
                                s.contains("codevalanche.harness_steer_delivered.v1")
                            })
                    })
                });
                let repaired=rt.steer(&ctx,&run,&json!({"action":"reconcile","messageId":"fixture-steer","message":"Continue carefully"})).unwrap();
                assert_eq!(
                    repaired["status"], "accepted",
                    "late native ACK must repair only the bound receipt: {repaired}"
                );
            } else {
                assert_eq!(
                    steering["status"], "accepted",
                    "native observed turn and signed UUID receipt must govern steering: {steering}"
                );
            }
            let retry = rt
                .steer(
                    &ctx,
                    &run,
                    &json!({"messageId":"fixture-steer","message":"Continue carefully"}),
                )
                .unwrap();
            assert_eq!(retry["status"], "accepted");
            assert_eq!(
                steering["receipt"]["attemptId"],
                retry["receipt"]["attemptId"]
            );
        }
        rt.approve(
            &ctx,
            &run,
            &json!({"approvalId":approval["approvalId"],"scope":"terminal.exec","grant":"auto"}),
        )
        .unwrap();
        let status = wait_settled(&rt, &ctx, &run);
        assert!(status.publication_error.is_none(), "{protocol}: {status:?}");
        let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
        assert_eq!(state["status"], "finished", "{protocol}: {state}");
        assert!(
            log.lock()
                .unwrap()
                .iter()
                .any(|s| s.starts_with("body:assistant:")
                    && s.contains(if protocol.starts_with("codex") {
                        "pending-99"
                    } else {
                        "fixture answer"
                    })),
            "{protocol}: {:?}",
            log.lock().unwrap()
        );
        if protocol == "claude-bg" {
            assert!(rt.execution_status(&ctx, &run).unwrap().retained);
            let mut next = ctx.clone();
            next.request_id = "request_native_followup".into();
            let second=rt.admit(&next,&json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"Follow-up"})).unwrap().run_id;
            rt.request_tool(&next,&second,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Follow-up","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
            rt.execute(&next, &second).unwrap();
            native_support::wait_until(|| {
                rt.state(&next, &second).unwrap().try_value().unwrap()["status"]
                    == "waiting_approval"
            });
            let approval = rt
                .store
                .read_run(&second)
                .unwrap()
                .into_iter()
                .find(|e| e["kind"] == "approval.requested")
                .unwrap()["payload"]
                .clone();
            rt.approve(&next,&second,&json!({"approvalId":approval["approvalId"],"scope":"terminal.exec","grant":"auto"})).unwrap();
            let settled = wait_settled(&rt, &next, &second);
            assert!(settled.publication_error.is_none(), "{settled:?}");
            assert!(settled.retained);
            assert_eq!(
                process.transfers.load(std::sync::atomic::Ordering::SeqCst),
                1,
                "second prompt must use the actual handoff callback"
            );
            assert!(
                !rt.execution_status(&ctx, &run).unwrap().retained,
                "prior run must no longer target adopted process"
            );
            rt.cancel(&ctx, &run, "user").unwrap();
            assert!(
                rt.execution_status(&next, &second).unwrap().retained,
                "old run cancel must not stop the new turn"
            );
            rt.revoke(&second).unwrap();
            native_support::wait_until(|| !rt.execution_status(&next, &second).unwrap().retained);
        }
    }
}

/// Folder trust (owner, 3 Nov 2026; Node's `claudeCliExternalAgentProvider`
/// no longer calls `requestClaudeRepositorySettingsTrust`): in a folder with
/// its own `.mcp.json` and no persisted trust, the Claude run asks nothing
/// before the CLI starts and launches without the folder's settings, hooks or
/// MCP servers. (The walk and the retired card stay replayed against Node in
/// tests/claude_repository_trust.rs.)
#[test]
fn claude_run_in_an_untrusted_folder_starts_without_a_card_and_without_its_settings() {
    let _disk = disk();
    {
        let temp = native_support::temporary();
        std::fs::write(temp.path().join(".mcp.json"), "{}").unwrap();
        let ordinary = Arc::new(Owners {
            log: Arc::new(Mutex::new(vec![])),
            root: temp.path().into(),
        });
        let (runner, _captured, release) = native_support::runner();
        release.send(true).unwrap();
        let mut environment = native_support::environment();
        let (marker, args) = (temp.path().join("marker"), temp.path().join("args"));
        environment.insert("FN3_FIXTURE_MARKER".into(), marker.display().to_string());
        environment.insert("FN3_FIXTURE_ARGS".into(), args.display().to_string());
        let resources = native_support::resources_with_environment(
            temp.path(),
            runner,
            Arc::new(native_support::Sink::default()),
            environment,
        );
        let process = Arc::new(ProcessOwner {
            model: resources.model.clone(),
            runner: resources.runner.clone(),
            authority: resources.authority.clone(),
            protocol: "claude",
            transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let now = "2026-10-28T13:00:00.000Z";
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let rt = NativeRuntime::new(
            store,
            RuntimeServices {
                materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(
                    ordinary.clone(),
                )),
                quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
                ai: process.clone(),
                host: process.clone(),
                plans: process.clone(),
                actors: Arc::new(NativeActors),
                conversations: ordinary.clone(),
                queue: ordinary.clone(),
                effects: ordinary.clone(),
                artifacts: ordinary.clone(),
                receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                    persistence: receipts::ReceiptStore::open(
                        temp.path(),
                        receipts::ReceiptKey::new(
                            "fixture-secret-never-production-1234567890".into(),
                        )
                        .unwrap(),
                    )
                    .unwrap(),
                }),
            },
            Arc::new(RealClock),
        );
        let ctx = AgentContext {
            projects: codevalanche_projects::ProjectsContext {
                storage_root: temp.path().into(),
                profile_dir: temp.path().into(),
                home_dir: temp.path().into(),
                tenant_id: "tenant_fixture".into(),
                owner_id: "fixture-user".into(),
                now: now.into(),
                authorization: None,
            },
            request_id: "request_native".into(),
            now: now.into(),
        };
        let run=rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"Fixture run"})).unwrap().run_id;
        rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Fixture run","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
        rt.execute(&ctx, &run).unwrap();
        native_support::wait_until(|| {
            rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"] == "waiting_approval"
        });
        let approval = rt
            .store
            .read_run(&run)
            .unwrap()
            .into_iter()
            .find(|e| e["kind"] == "approval.requested")
            .unwrap()["payload"]
            .clone();
        rt.approve(&ctx,&run,&json!({"approvalId":approval["approvalId"],"scope":"terminal.exec","grant":"auto"})).unwrap();
        wait_settled(&rt, &ctx, &run);
        assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished");
        let kinds: Vec<String> = rt.store.read_run(&run).unwrap().iter().map(|e| e["kind"].as_str().unwrap().to_owned()).collect();
        assert!(!kinds.iter().any(|k| k.starts_with("user_question.")), "no folder-trust card: {kinds:?}");
        let args = std::fs::read_to_string(&args).unwrap();
        let sources = args.lines().skip_while(|a| *a != "--setting-sources").nth(1);
        assert_eq!(sources, Some("user"), "{args}");
        // n10-NATIV audit V4: only the folder's settings are held (sources
        // above); the owner's own hooks are not switched off.
        assert!(!args.contains("\"disableAllHooks\":true"), "{args}");
        // n10 NATIV (Maintainer, 15 Nov 2026): the app adds no ask rule; a push asks
        // only where Claude Code's own mode asks.
        assert!(!args.contains("Bash(git push *)") && !args.contains("\"ask\""), "{args}");
    }
}

/// The real clock, moved ahead by as much as a test asks.
#[derive(Default)]
struct LaterClock(std::sync::atomic::AtomicI64);
impl codevalanche_agent_runtime::clock::RuntimeClock for LaterClock {
    fn now(&self) -> String {
        let at = chrono::DateTime::from_timestamp_millis(self.unix_ms() as i64).unwrap();
        at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }
    fn unix_ms(&self) -> u64 {
        RealClock.unix_ms() + self.0.load(std::sync::atomic::Ordering::SeqCst) as u64
    }
}

/// L4b: a question one of our own tools asks inside a running run (the
/// Supabase change confirmation, the Computer Use questions) travels the
/// harness permission road: an `approval.requested` card with its
/// `nativeRequest`, answered through `approve`, delivered only while the tool
/// still waits (`waitForCodevalancheDesktopNativeApproval` +
/// `resolveCodevalancheDesktopNativeApproval`).
#[test]
fn a_tool_question_is_carded_on_its_run_and_answered_through_approve() {
    let _disk = disk();
    let clock = Arc::new(LaterClock::default());
    use codevalanche_agent_runtime::runtime::tool_approvals::{kernel_grant, waiting, ToolApprovalRequest, ToolDecision};
    let temp = native_support::temporary();
    let log = Arc::new(Mutex::new(vec![]));
    let ordinary = Arc::new(Owners { log: log.clone(), root: temp.path().into() });
    let (runner, _captured, release) = native_support::runner();
    release.send(true).unwrap();
    let resources = native_support::resources_with_environment(
        temp.path(),
        runner,
        Arc::new(native_support::Sink::default()),
        native_support::environment(),
    );
    let process = Arc::new(ProcessOwner {
        model: resources.model.clone(),
        runner: resources.runner.clone(),
        authority: resources.authority.clone(),
        protocol: "codex",
        transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    });
    let now = "2026-10-28T13:00:00.000Z";
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let rt = NativeRuntime::new(
        store,
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(ordinary.clone())),
            quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
            ai: process.clone(),
            host: process.clone(),
            plans: process.clone(),
            actors: Arc::new(NativeActors),
            conversations: ordinary.clone(),
            queue: ordinary.clone(),
            effects: ordinary.clone(),
            artifacts: ordinary.clone(),
            receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                persistence: receipts::ReceiptStore::open(
                    temp.path(),
                    receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap(),
                )
                .unwrap(),
            }),
        },
        clock.clone(),
    );
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().into(),
            profile_dir: temp.path().into(),
            home_dir: temp.path().into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: "request_native".into(),
        now: now.into(),
    };
    assert_eq!(kernel_grant("supabase.change", "batch"), "auto");
    assert_eq!(kernel_grant("computer_use.app_access", "batch"), "batch");
    let run=rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"Fixture run"})).unwrap().run_id;
    // No run of this runtime: nobody to ask.
    assert!(!rt.owns_run("run_elsewhere"));
    rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Fixture run","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
    rt.execute(&ctx, &run).unwrap();
    native_support::wait_until(|| rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"] == "waiting_approval");
    assert!(rt.owns_run(&run));
    assert_eq!(rt.run_choice(&run).map(|c| c.model_id), Some("fixture-model".into()));
    let card = |id: &str| {
        rt.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "approval.requested" && e["payload"]["approvalId"] == id).map(|e| e["payload"].clone())
    };
    let ask = |id: &'static str, method: &'static str, cancel: Arc<std::sync::atomic::AtomicBool>| {
        let (rt, ctx, run) = (rt.clone(), ctx.clone(), run.clone());
        std::thread::spawn(move || {
            rt.request_tool_approval(
                &ctx,
                ToolApprovalRequest {
                    run_id: &run,
                    approval_id: id,
                    scope: "remote.execute",
                    native_request: json!({"harnessId":"codex","method":method,"title":"Supabase","commandPreview":"update t set a=1","cwd":"Shop DB"}),
                },
                &|| cancel.load(std::sync::atomic::Ordering::SeqCst),
            )
            .map_err(|e| e.code)
        })
    };
    let never = || Arc::new(std::sync::atomic::AtomicBool::new(false));

    // The Supabase "for this conversation" answer: delivered as allow_session,
    // journaled as a one-time kernel grant and never batched.
    let asking = ask("native_service_supabase_a", "supabase.change", never());
    native_support::wait_until(|| card("native_service_supabase_a").is_some());
    let payload = card("native_service_supabase_a").unwrap();
    assert_eq!(payload["scope"], "remote.execute");
    assert_eq!(payload["nativeRequest"]["method"], "supabase.change");
    assert_eq!(payload["nativeRequest"]["commandPreview"], "update t set a=1");
    assert_eq!(payload["capabilityId"], "external_agent.run", "the card belongs to the run's own running tool");
    assert!(waiting(&run, "native_service_supabase_a", "remote.execute"));
    rt.approve(&ctx, &run, &json!({"approvalId":"native_service_supabase_a","scope":"remote.execute","grant":"batch","batched":true})).unwrap();
    assert_eq!(asking.join().unwrap(), Ok(ToolDecision::AllowSession));
    let granted = rt.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "approval.granted" && e["payload"]["approvalId"] == "native_service_supabase_a").expect("granted");
    assert_eq!(granted["payload"]["grant"], "auto");
    assert!(!rt.store.read_run(&run).unwrap().iter().any(|e| e["kind"] == "approval.batched"));
    // Answered once: a second answer finds nothing waiting.
    assert!(rt.approve(&ctx, &run, &json!({"approvalId":"native_service_supabase_a","scope":"remote.execute","grant":"auto"})).is_err());

    // The wait has no clock: an hour later the question is still there and the
    // late yes still reaches the tool.
    let asking = ask("native_computer_use_late", "computer_use.app_access", never());
    native_support::wait_until(|| card("native_computer_use_late").is_some());
    clock.0.fetch_add(60 * 60_000, std::sync::atomic::Ordering::SeqCst);
    assert!(waiting(&run, "native_computer_use_late", "remote.execute"));
    rt.approve(&ctx, &run, &json!({"approvalId":"native_computer_use_late","scope":"remote.execute","grant":"auto"})).unwrap();
    assert_eq!(asking.join().unwrap(), Ok(ToolDecision::AllowOnce));

    // A deny reaches the tool as a deny.
    let asking = ask("native_computer_use_b", "computer_use.app_access", never());
    native_support::wait_until(|| card("native_computer_use_b").is_some());
    rt.approve(&ctx, &run, &json!({"approvalId":"native_computer_use_b","scope":"remote.execute","grant":"deny"})).unwrap();
    assert_eq!(asking.join().unwrap(), Ok(ToolDecision::Deny));

    // Cancelled while waiting: the wait ends refused, the card is no longer
    // answerable and nothing is granted.
    let cancel = never();
    let asking = ask("native_service_supabase_c", "supabase.change", cancel.clone());
    native_support::wait_until(|| card("native_service_supabase_c").is_some());
    cancel.store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(asking.join().unwrap(), Err("native_approval_cancelled".into()));
    assert!(!waiting(&run, "native_service_supabase_c", "remote.execute"));
    let late = rt.approve(&ctx, &run, &json!({"approvalId":"native_service_supabase_c","scope":"remote.execute","grant":"auto"})).unwrap_err();
    assert_eq!(late.code, "native_approval_expired");
    // Cancelled before asking: no card at all.
    let gone = Arc::new(std::sync::atomic::AtomicBool::new(true));
    assert_eq!(ask("native_service_supabase_d", "supabase.change", gone).join().unwrap(), Err("native_approval_cancelled".into()));
    assert!(card("native_service_supabase_d").is_none());

    // The harness's own question is still answered through the same route.
    let native = rt.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "approval.requested" && e["payload"]["scope"] == "terminal.exec").unwrap()["payload"].clone();
    rt.approve(&ctx, &run, &json!({"approvalId":native["approvalId"],"scope":"terminal.exec","grant":"auto"})).unwrap();
    // The fixture's hundred deltas are journaled one by one; under a loaded
    // test process that alone can outlast `wait_settled`'s ten seconds.
    let started = std::time::Instant::now();
    while rt.execution_status(&ctx, &run).unwrap().running {
        assert!(started.elapsed().as_secs() < 90, "fixture execution failed to settle");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_none(), "{status:?}");
    // The run is over: a question now finds no running run.
    assert_eq!(ask("native_service_supabase_e", "supabase.change", never()).join().unwrap(), Err("native_approval_cancelled".into()));
}

/// L4b: a Codex `item/tool/call` for one of our own tools is answered by the
/// effect owner over the real process: with its result, or with the JSON-RPC
/// error the incumbent's router answers Computer Use with (`-32602` /
/// `-32003`, `runtime::RPC_ERROR`), never with both.
#[test]
fn a_tool_call_is_answered_with_its_result_or_a_json_rpc_error() {
    let _disk = disk();
    assert_eq!(codevalanche_agent_runtime::runtime::RPC_ERROR, "codevalancheRpcError");
    let answered = |tool: &str| -> Value {
        let temp = native_support::temporary();
        let log = Arc::new(Mutex::new(vec![]));
        let ordinary = Arc::new(Owners { log: log.clone(), root: temp.path().into() });
        let (runner, _captured, release) = native_support::runner();
        release.send(true).unwrap();
        let frames = temp.path().join("stdin.log");
        let mut environment = native_support::environment();
        environment.insert("FN3_FIXTURE_TOOL_CALL".into(), tool.into());
        environment.insert("FN3_FIXTURE_LOG".into(), frames.display().to_string());
        let resources = native_support::resources_with_environment(
            temp.path(),
            runner,
            Arc::new(native_support::Sink::default()),
            environment,
        );
        let process = Arc::new(ProcessOwner {
            model: resources.model.clone(),
            runner: resources.runner.clone(),
            authority: resources.authority.clone(),
            protocol: "codex",
            transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let now = "2026-10-28T13:00:00.000Z";
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let rt = NativeRuntime::new(
            store,
            RuntimeServices {
                materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(ordinary.clone())),
                quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
                ai: process.clone(),
                host: process.clone(),
                plans: process.clone(),
                actors: Arc::new(NativeActors),
                conversations: ordinary.clone(),
                queue: ordinary.clone(),
                effects: ordinary.clone(),
                artifacts: ordinary.clone(),
                receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                    persistence: receipts::ReceiptStore::open(
                        temp.path(),
                        receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap(),
                    )
                    .unwrap(),
                }),
            },
            Arc::new(RealClock),
        );
        let ctx = AgentContext {
            projects: codevalanche_projects::ProjectsContext {
                storage_root: temp.path().into(),
                profile_dir: temp.path().into(),
                home_dir: temp.path().into(),
                tenant_id: "tenant_fixture".into(),
                owner_id: "fixture-user".into(),
                now: now.into(),
                authorization: None,
            },
            request_id: "request_native".into(),
            now: now.into(),
        };
        let run=rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"Fixture run"})).unwrap().run_id;
        rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Fixture run","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
        rt.execute(&ctx, &run).unwrap();
        let status = wait_settled(&rt, &ctx, &run);
        assert!(status.publication_error.is_none(), "{status:?}");
        assert!(log.lock().unwrap().iter().any(|line| line.starts_with("effect:native.tool.call")), "{:?}", log.lock().unwrap());
        let written = std::fs::read_to_string(&frames).unwrap();
        written
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|frame| frame["id"] == "tool-call/1")
            .expect("the tool call was answered")
    };
    let failed = answered("fixture_rpc_error");
    assert_eq!(failed["error"], json!({"code":-32003,"message":"fixture_tool_failed"}));
    assert!(failed.get("result").is_none(), "{failed}");
    let ok = answered("fixture_tool");
    assert_eq!(ok["result"]["contentItems"][0]["text"], "fixture tool answer");
    assert!(ok.get("error").is_none(), "{ok}");
}

/// Full is a native plan fact even when the app's admission policy starts at Ask.
/// As the real CLIs (review #3, Astra #6): Full reaches the CLI as its own full
/// mode (Codex `approvalPolicy: "never"`, Claude Code `--permission-mode
/// bypassPermissions`), the CLI then asks nothing and the app adds no card.
#[test]
fn full_native_plans_answer_permissions_without_any_approval_event() {
    let _disk = disk();
    fn wait_full(condition: impl Fn() -> bool) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
        while !condition() {
            assert!(std::time::Instant::now() < deadline, "Full fixture did not deliver its native event");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    fn http_alive(address: &str) -> bool {
        use std::io::{Read, Write};
        let Ok(address) = address.trim().parse::<std::net::SocketAddr>() else { return false };
        assert!(address.ip().is_loopback());
        let Ok(mut socket) = std::net::TcpStream::connect_timeout(&address, std::time::Duration::from_millis(200)) else { return false };
        let _ = socket.set_read_timeout(Some(std::time::Duration::from_millis(500)));
        if socket.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").is_err() { return false }
        let mut response = String::new();
        socket.read_to_string(&mut response).is_ok() && response.ends_with("alive")
    }
    for protocol in ["codex-full", "claude-full", "codex-full-question", "codex-full-elicitation", "codex-full-elicitation-stop"] {
        let temp = native_support::temporary();
        let project = temp.path().join("project");
        let scratch = temp.path().join("sibling-scratch");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&scratch).unwrap();
        assert_eq!(project.parent(), scratch.parent());
        assert!(!scratch.starts_with(&project));
        let outside_file = scratch.join("outside-write.txt");
        let shell_file = scratch.join("shell-output.txt");
        let address_file = scratch.join("http-address.txt");
        let replies_file = scratch.join("protocol-replies.jsonl");
        let args_file = scratch.join("cli-args.txt");
        let log = Arc::new(Mutex::new(vec![]));
        let ordinary = Arc::new(Owners { log: log.clone(), root: project.clone() });
        let (runner, _captured, release) = native_support::runner();
        release.send(true).unwrap();
        let mut environment = native_support::environment();
        let elicitation = protocol.starts_with("codex-full-elicitation");
        if elicitation {
            // n10 V5: an MCP server's own form, on a full-access run.
            let script = temp.path().join("native-elicitation.jsonl");
            std::fs::write(&script, json!({"id":"elicit-1","method":"mcpServer/elicitation/request","params":{"threadId":"fixture-thread","turnId":"fixture-turn","serverName":"github","mode":"form","message":"Which repository?","requestedSchema":{"type":"object","properties":{"repo":{"type":"string","minLength":1}},"required":["repo"]}}}).to_string()).unwrap();
            environment.insert("FN3_FIXTURE_TURN_SCRIPT".into(), script.to_string_lossy().into_owned());
            environment.insert("FN3_FIXTURE_LOG".into(), replies_file.to_string_lossy().into_owned());
        } else if protocol != "codex-full-question" {
            environment.insert("FN3_FIXTURE_FULL_IO_OUTSIDE_FILE".into(), outside_file.to_string_lossy().into_owned());
            environment.insert("FN3_FIXTURE_FULL_IO_SHELL_FILE".into(), shell_file.to_string_lossy().into_owned());
            environment.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), address_file.to_string_lossy().into_owned());
            environment.insert("FN3_FIXTURE_LOG".into(), replies_file.to_string_lossy().into_owned());
            environment.insert("FN3_FIXTURE_PENDING_CHUNKS".into(), "1".into());
            environment.insert("FN3_FIXTURE_CLI_MODE_FAITHFUL".into(), "1".into());
            environment.insert("FN3_FIXTURE_ARGS".into(), args_file.to_string_lossy().into_owned());
        }
        if protocol == "codex-full-question" {
            let script = temp.path().join("native-question.jsonl");
            std::fs::write(&script, json!({"id":"question-request","method":"item/tool/requestUserInput","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"question-item","questions":[{"id":"choice","header":"Fixture","question":"Pick a fixture option","options":[{"label":"One"},{"label":"Two"}]}]}}).to_string()).unwrap();
            environment.insert("FN3_FIXTURE_TURN_SCRIPT".into(), script.to_string_lossy().into_owned());
        }
        let mut resources = native_support::resources_with_environment(
            &project,
            runner,
            Arc::new(native_support::Sink::default()),
            environment,
        );
        let live = Arc::new(std::sync::atomic::AtomicBool::new(true));
        resources.authority = Arc::new(native_support::Authority(live.clone()));
        let process = Arc::new(ProcessOwner {
            model: resources.model.clone(),
            runner: resources.runner.clone(),
            authority: resources.authority.clone(),
            protocol,
            transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let now = "2026-10-28T13:00:00.000Z";
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let rt = NativeRuntime::new(
            store,
            RuntimeServices {
                materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(ordinary.clone())),
                quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
                ai: process.clone(),
                host: process.clone(),
                plans: process.clone(),
                actors: Arc::new(NativeActors),
                conversations: ordinary.clone(),
                queue: ordinary.clone(),
                effects: ordinary.clone(),
                artifacts: ordinary.clone(),
                receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                    persistence: receipts::ReceiptStore::open(
                        temp.path(),
                        receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap(),
                    )
                    .unwrap(),
                }),
            },
            Arc::new(RealClock),
        );
        let ctx = AgentContext {
            projects: codevalanche_projects::ProjectsContext {
                storage_root: temp.path().into(),
                profile_dir: temp.path().into(),
                home_dir: temp.path().into(),
                tenant_id: "tenant_fixture".into(),
                owner_id: "fixture-user".into(),
                now: now.into(),
                authorization: None,
            },
            request_id: "request_native".into(),
            now: now.into(),
        };

        let run=rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",project.display()),"conversationId":"conversation_fixture"},"goal":"Fixture run"})).unwrap().run_id;
        rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Fixture run","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
        rt.execute(&ctx, &run).unwrap();
        if elicitation {
            let replies = || std::fs::read_to_string(&replies_file).unwrap_or_default().lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .filter(|frame| frame["id"] == "elicit-1" && frame.get("method").is_none())
                .collect::<Vec<_>>();
            wait_full(|| rt.store.read_run(&run).unwrap().iter().any(|e| e["kind"] == "user_question.requested"));
            let events = rt.store.read_run(&run).unwrap();
            let asked = events.iter().find(|e| e["kind"] == "user_question.requested").unwrap()["payload"].clone();
            assert_eq!(asked["elicitation"]["serverName"], "github", "{asked}");
            assert_eq!(asked["elicitation"]["fields"][0]["name"], "repo");
            assert!(!events.iter().any(|e| e["kind"] == "approval.requested"));
            let pending = rt.state(&ctx, &run).unwrap().try_value().unwrap()["pendingUserQuestion"].clone();
            assert_eq!(pending["elicitation"]["message"], "Which repository?", "the projection carries the card");
            std::thread::sleep(std::time::Duration::from_millis(300));
            assert!(replies().is_empty(), "even on full access nothing answers the server's form for the owner");
            let request_id = asked["requestId"].clone();
            if protocol.ends_with("-stop") {
                // Stop is the CLI's own interrupt (n10 NATIV): Codex settles
                // its pending form itself, as in the terminal; the card closes.
                rt.cancel(&ctx, &run, "fixture Stop").unwrap();
                assert!(rt.store.read_run(&run).unwrap().iter().any(|e| e["kind"] == "user_question.cancelled"), "the card closes");
                wait_full(|| std::fs::read_to_string(&replies_file).unwrap_or_default().contains("\"turn/interrupt\""));
                assert!(replies().is_empty(), "the app adds no answer of its own to the interrupted form");
                // RV5 C1: the click after the run has ended, deterministically.
                wait_full(|| rt.store.read_run(&run).unwrap().iter().any(|e| e["kind"] == "run.cancelled"));
                let closed = rt.api_action(&ctx, &run, &json!({"action":"answer_user_question","requestId":request_id,"elicitation":{"action":"decline"}})).unwrap_err();
                assert_eq!((closed.status, closed.code.as_str()), (409, "elicitation_closed"), "a late click finds it closed");
            } else {
                let answer = |content: Value| rt.api_action(&ctx, &run, &json!({"action":"answer_user_question","requestId":request_id,"elicitation":{"action":"accept","content":content}}));
                let refused = answer(json!({"repo":""})).unwrap_err();
                assert_eq!((refused.status, refused.code.as_str()), (400, "elicitation_content_invalid"));
                assert_eq!(refused.details, Some(json!({"field":"repo","rule":"invalid"})));
                assert!(replies().is_empty(), "a refused answer reaches nobody");
                answer(json!({"repo":"creator"})).unwrap();
                wait_full(|| !replies().is_empty());
                assert_eq!(replies()[0]["result"], json!({"action":"accept","content":{"repo":"creator"}}), "Codex reads the owner's answer");
                let closed = answer(json!({"repo":"creator"})).unwrap_err();
                assert_eq!((closed.status, closed.code.as_str()), (409, "elicitation_closed"));
                let kinds: Vec<Value> = rt.store.read_run(&run).unwrap().iter().map(|e| e["kind"].clone()).collect();
                assert!(kinds.contains(&json!("user_question.answered")) && kinds.contains(&json!("user_question.resume_started")), "{kinds:?}");
                rt.cancel(&ctx, &run, "fixture cleanup").unwrap();
            }
            assert!(replies().len() <= 1, "one answer per request");
            rt.revoke(&run).unwrap();
            continue;
        }
        if protocol == "codex-full-question" {
            wait_full(|| rt.store.read_run(&run).unwrap().iter().any(|e| e["kind"] == "user_question.requested"));
            assert!(!rt.store.read_run(&run).unwrap().iter().any(|e| e["kind"] == "approval.requested"));
            rt.cancel(&ctx, &run, "fixture question cleanup").unwrap();
            rt.revoke(&run).unwrap();
            continue;
        }
        wait_full(|| {
            let events = rt.store.read_run(&run).unwrap();
            events.iter().any(|e| e["kind"] == "approval.requested")
                || !rt.execution_status(&ctx, &run).unwrap().running
        });
        let events = rt.store.read_run(&run).unwrap();
        let approvals = events.iter().filter(|e| e["kind"] == "approval.requested").count();
        if approvals > 0 { rt.cancel(&ctx, &run, "fixture cleanup").unwrap(); }
        assert_eq!(approvals, 0, "{protocol}: on Full the CLI asks nothing and the app adds no card");
        let status = wait_settled(&rt, &ctx, &run);
        assert!(status.publication_error.is_none());
        assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished");
        // These files are produced by an actual shell under the fake native CLI,
        // in an owned sibling of its project; protocol frames alone cannot pass.
        let io_done = std::fs::read_to_string(&outside_file).is_ok_and(|value| value == "outside-full-access")
            && std::fs::read_to_string(&shell_file).is_ok_and(|value| value == "shell-ran");
        if !io_done { let _ = rt.cancel(&ctx, &run, "fixture IO cleanup"); let _ = rt.revoke(&run); }
        assert!(io_done, "{protocol}: Full did not execute the shell and sibling scratch write");
        wait_full(|| std::fs::read_to_string(&address_file).is_ok_and(|address| http_alive(&address)));
        let address = std::fs::read_to_string(&address_file).unwrap();
        let replies = std::fs::read_to_string(&replies_file).unwrap();
        let frames: Vec<Value> = replies.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()).collect();
        if protocol == "codex-full" {
            assert!(frames.iter().any(|f| f["method"] == "turn/start" && f["params"]["approvalPolicy"] == "never"
                && f["params"]["permissions"] == ":danger-full-access"), "{protocol}: Full reaches Codex as its own full mode");
        } else {
            let args = std::fs::read_to_string(&args_file).unwrap();
            assert!(args.contains("--permission-mode\nbypassPermissions"), "{protocol}: Full reaches Claude Code as Bypass: {args}");
        }
        assert!(!frames.iter().any(|f| f["id"] == "opaque-request/α" || f["response"]["request_id"] == "permission-fixture"),
            "{protocol}: nothing was asked, so the app answered nothing in the owner's place");
        assert!(http_alive(&address), "the actual HTTP child must answer after the native turn finished");
        use codevalanche_agent_runtime::runtime::tool_approvals::{ToolApprovalRequest, ToolDecision, waiting};
        assert!(status.retained, "the Full grant must remain usable by this retained owner");
        let ask = |caller: &AgentContext, id: &str, method: &str, cancelled: bool| {
            rt.request_tool_approval(caller, ToolApprovalRequest {
                run_id: &run, approval_id: id, scope: "remote.execute",
                native_request: json!({"method":method,"permissionMode":"full","computerUse":{"application":"Notepad"}}),
            }, &|| cancelled)
        };
        // A tool that stays on the computer: Full answers it without a card.
        assert_eq!(ask(&ctx, "full_app", "computer_use.app_access", false).unwrap(), ToolDecision::AllowOnce);
        assert!(!waiting(&run, "full_app", "remote.execute"));
        // n10-NATIV (Maintainer, 15 Nov; as regression_full_access_never_requests_tool_approval):
        // Full answers the app's own tools as the agent's CLI on full would,
        // those that act outside the computer included: no card, no wait.
        for (id, method) in [("full_risk", "computer_use.risky_action"), ("full_db", "supabase.change")] {
            let asked_at = std::time::Instant::now();
            let decision = rt.request_tool_approval(&ctx, ToolApprovalRequest {
                run_id: &run, approval_id: id, scope: "remote.execute",
                native_request: json!({"method":method,"permissionMode":"full"}),
            }, &|| asked_at.elapsed() > std::time::Duration::from_secs(3));
            assert!(matches!(decision, Ok(ToolDecision::AllowOnce)), "{protocol}: Full asked for {method}: {decision:?}");
            assert!(!waiting(&run, id, "remote.execute"));
        }
        let events = rt.store.read_run(&run).unwrap();
        assert!(!events.iter().any(|e| e["kind"] == "approval.requested"), "{protocol}: Full journaled an approval card");
        assert!(!events.iter().any(|e| matches!(e["kind"].as_str(), Some("approval.batched" | "approval.granted"))));
        for foreign in ["tenant", "actor"] {
            let mut caller = ctx.clone();
            if foreign == "tenant" { caller.projects.tenant_id = "foreign".into(); }
            else { caller.projects.owner_id = "foreign".into(); }
            assert!(ask(&caller, "full_foreign", "computer_use.app_access", false).is_err());
        }
        assert_eq!(ask(&ctx, "full_cancelled", "computer_use.app_access", true).unwrap_err().code, "native_approval_cancelled");
        if protocol == "codex-full" {
            live.store(false, std::sync::atomic::Ordering::SeqCst);
            // The physical owner's revocation monitor can close it before this call.
            assert!(ask(&ctx, "full_revoked", "computer_use.app_access", false).is_err());
        } else {
            rt.cancel(&ctx, &run, "fixture Stop").unwrap();
            assert!(ask(&ctx, "full_stopped", "computer_use.app_access", false).is_err());
        }
        rt.revoke(&run).unwrap();
        wait_full(|| !http_alive(&address));
    }
}


/// Check of 1.1.58 (11 Nov 2026): on the reference system a local model answered
/// only the first prompt of a conversation; the second failed
/// `codex_retained_session_binding_mismatch`, and the engine kept three rounds
/// with nothing running, so it never switched to another model. The fixture
/// model here holds one engine round per admission, as a managed local engine
/// reservation does.
struct LocalEngineModel {
    inner: Arc<dyn ModelReservation>,
    rounds: Arc<std::sync::atomic::AtomicIsize>,
    released: std::sync::atomic::AtomicBool,
}
impl LocalEngineModel {
    fn give_back(&self) {
        if !self.released.swap(true, std::sync::atomic::Ordering::SeqCst) {
            self.rounds.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        }
    }
}
impl Drop for LocalEngineModel {
    fn drop(&mut self) {
        self.give_back();
    }
}
impl ModelReservation for LocalEngineModel {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<codevalanche_agent_runtime::ports::LaunchMaterial> {
        self.inner.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.inner.assert_current()
    }
    fn holds_local_engine(&self) -> bool {
        true
    }
    fn release_local_engine(&self) {
        self.give_back();
    }
}
/// Admits each run with a fresh reservation holding one round.
struct LocalEngineAi {
    model: Arc<dyn ModelReservation>,
    rounds: Arc<std::sync::atomic::AtomicIsize>,
}
impl NativeAiPort for LocalEngineAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        Ok(self.model.facts().clone())
    }
    fn acquire(&self, _: &AgentContext, _: &AcquireModel) -> AgentResult<ModelAdmission> {
        self.rounds.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(ModelAdmission::Ready(Arc::new(LocalEngineModel {
            inner: self.model.clone(),
            rounds: self.rounds.clone(),
            released: std::sync::atomic::AtomicBool::new(false),
        })))
    }
}

#[test]
fn a_local_engine_conversation_answers_every_turn_and_gives_each_round_back() {
    let _disk = disk();
    for protocol in ["codex", "claude", "codex-refuse", "codex-stop", "codex-closed"] {
        let temp = native_support::temporary();
        let log = Arc::new(Mutex::new(vec![]));
        let ordinary = Arc::new(Owners { log: log.clone(), root: temp.path().into() });
        let (runner, captured, release) = native_support::runner();
        // One go-ahead per process start: each local turn starts a fresh one.
        release.send(true).unwrap();
        let resources = native_support::resources_with_environment(
            temp.path(),
            runner,
            Arc::new(native_support::Sink::default()),
            native_support::environment(),
        );
        let process = Arc::new(ProcessOwner {
            model: resources.model.clone(),
            runner: resources.runner.clone(),
            authority: resources.authority.clone(),
            protocol,
            transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let rounds = Arc::new(std::sync::atomic::AtomicIsize::new(0));
        let ai = Arc::new(LocalEngineAi { model: resources.model.clone(), rounds: rounds.clone() });
        let now = "2026-11-11T20:00:00.000Z";
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let rt = NativeRuntime::new(
            store,
            RuntimeServices {
                materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(ordinary.clone())),
                quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
                ai,
                host: process.clone(),
                plans: process.clone(),
                actors: Arc::new(NativeActors),
                conversations: ordinary.clone(),
                queue: ordinary.clone(),
                effects: ordinary.clone(),
                artifacts: ordinary.clone(),
                receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                    persistence: receipts::ReceiptStore::open(
                        temp.path(),
                        receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap(),
                    )
                    .unwrap(),
                }),
            },
            Arc::new(RealClock),
        );
        let turns = match protocol { "codex-refuse" | "codex-closed" => 1, "codex-stop" => 2, _ => 3 };
        for turn in 0..turns {
            let ctx = AgentContext {
                projects: codevalanche_projects::ProjectsContext {
                    storage_root: temp.path().into(),
                    profile_dir: temp.path().into(),
                    home_dir: temp.path().into(),
                    tenant_id: "tenant_fixture".into(),
                    owner_id: "fixture-user".into(),
                    now: now.into(),
                    authorization: None,
                },
                request_id: format!("request_local_{turn}"),
                now: now.into(),
            };
            let run = rt.admit(&ctx, &json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_local"},"goal":format!("Turn {turn}")})).unwrap().run_id;
            rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":format!("Turn {turn}"),"modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
            if turn > 0 {
                // The fixture runner signals each start once and waits for its go-ahead.
                let _ = captured.try_recv();
                release.send(true).unwrap();
            }
            let turn_started = std::time::Instant::now();
            let executed = rt.execute(&ctx, &run);
            if protocol == "codex-refuse" {
                // Refused after admission: the run fails, and its round goes back.
                let failed = executed.is_err() || {
                    native_support::wait_until(|| rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"] == "failed");
                    true
                };
                assert!(failed);
                native_support::wait_until(|| rounds.load(std::sync::atomic::Ordering::SeqCst) == 0);
                eprintln!("{protocol}: refused after admission, engine rounds held = {}", rounds.load(std::sync::atomic::Ordering::SeqCst));
                continue;
            }
            executed.unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"] != "waiting_approval" {
                if std::time::Instant::now() > deadline {
                    let kinds: Vec<_> = rt.store.read_run(&run).unwrap().into_iter().map(|e| format!("{} {}", e["kind"], e["payload"].to_string().chars().take(300).collect::<String>())).collect();
                    panic!("{protocol} turn {turn}: no approval request; events:
{}", kinds.join("
"));
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            if protocol == "codex-closed" {
                // The conversation is deleted or archived mid-turn: its run stops
                // and the round goes back (check of 1.1.58).
                assert_eq!(rt.cancel_conversation_runs(&ctx, "workspace_fixture", "conversation_local", "user"), 1);
                let settled = settle_patiently(&rt, &ctx, &run);
                assert!(!settled.retained);
                native_support::wait_until(|| rounds.load(std::sync::atomic::Ordering::SeqCst) == 0);
                assert_eq!(rt.cancel_conversation_runs(&ctx, "workspace_fixture", "conversation_local", "user"), 0, "nothing left running");
                eprintln!("{protocol}: conversation closed mid-turn, engine rounds held = {}", rounds.load(std::sync::atomic::Ordering::SeqCst));
                continue;
            }
            if protocol == "codex-stop" && turn == 0 {
                // Stop mid-turn: the round goes back at once and the next turn answers.
                rt.cancel(&ctx, &run, "user").unwrap();
                let settled = settle_patiently(&rt, &ctx, &run);
                assert!(!settled.retained);
                native_support::wait_until(|| rounds.load(std::sync::atomic::Ordering::SeqCst) == 0);
                eprintln!("{protocol} turn {turn}: stopped, engine rounds held = {}", rounds.load(std::sync::atomic::Ordering::SeqCst));
                continue;
            }
            let approval = rt.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "approval.requested").unwrap()["payload"].clone();
            rt.approve(&ctx, &run, &json!({"approvalId":approval["approvalId"],"scope":"terminal.exec","grant":"auto"})).unwrap();
            let settled = settle_patiently(&rt, &ctx, &run);
            let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
            assert_eq!(state["status"], "finished", "{protocol} turn {turn}: {state}");
            assert!(!settled.retained, "{protocol} turn {turn}: a local engine run keeps no idle process");
            native_support::wait_until(|| rounds.load(std::sync::atomic::Ordering::SeqCst) == 0);
            eprintln!("{protocol} turn {turn}: finished in {:?}, engine rounds held = {}", turn_started.elapsed(), rounds.load(std::sync::atomic::Ordering::SeqCst));
        }
        assert_eq!(process.transfers.load(std::sync::atomic::Ordering::SeqCst), 0, "{protocol}: no retained handoff");
        assert_eq!(rounds.load(std::sync::atomic::Ordering::SeqCst), 0, "{protocol}: every round given back");
    }
}

/// `wait_settled` with room for a loaded machine (the whole file runs at once).
fn settle_patiently(rt: &NativeRuntime, ctx: &AgentContext, run: &str) -> ExecutionStatus {
    let started = std::time::Instant::now();
    loop {
        let status = rt.execution_status(ctx, run).unwrap();
        if !status.running {
            return status;
        }
        assert!(started.elapsed().as_secs() < 60, "fixture execution failed to settle");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

/// Starts the fake app-server under FN3_TEST_NODE.
struct NodeModel(Arc<dyn ModelReservation>, Arc<std::sync::atomic::AtomicUsize>);
impl ModelReservation for NodeModel {
    fn facts(&self) -> &ModelFacts {
        self.0.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.0.assert_current()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<codevalanche_agent_runtime::ports::LaunchMaterial> {
        self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.planned_launch(args)
    }
    fn planned_launch(&self, args: &[String]) -> AgentResult<codevalanche_agent_runtime::ports::LaunchMaterial> {
        let mut material = self.0.launch_material(args)?;
        material.executable = std::env::var_os("FN3_TEST_NODE").expect("set FN3_TEST_NODE to a Node executable").into();
        Ok(material)
    }
}

/// COR-R2 (probe 1.1.78.6, run_missions_fb27415229e3cf2fbec92b9d95828a04): the
/// app-server kept for a worker's thread exited after its turn (a crash, a
/// kill, or its own exit after an interrupt). The next turn of that thread
/// failed in about a second with `codex_cli_adoption_refused`, because it was
/// handed to the dead process. It now starts a fresh app-server that resumes
/// the same thread, and answers.
#[test]
fn cor_r2_a_turn_after_the_kept_app_server_died_starts_a_fresh_one_on_the_same_thread() {
    let _disk = disk();
    let temp = native_support::temporary();
    let marker = temp.path().join("first-app-server-exited");
    std::fs::write(temp.path().join("codex-crash.cjs"), format!(r#"
const fs = require('node:fs');
const marker = {marker};
const first = !fs.existsSync(marker);
let threadMethod = '';
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
require('node:readline').createInterface({{input:process.stdin}}).on('line', line => {{
 const request = JSON.parse(line); if (request.id === undefined) return;
 if (request.method.startsWith('thread/')) threadMethod = request.method;
 emit({{id:request.id,result:{{userAgent:'fixture',thread:{{id:'fixture-thread'}},turn:{{id:'fixture-turn'}}}}}});
 if (request.method === 'turn/start') {{
  emit({{method:'item/completed',params:{{threadId:'fixture-thread',turnId:'fixture-turn',item:{{type:'agentMessage',id:'answer',text:first ? 'first answer' : 'answer after restart via ' + threadMethod}}}}}});
  emit({{method:'turn/completed',params:{{threadId:'fixture-thread',turn:{{id:'fixture-turn',status:'completed',items:[]}}}}}});
  // The first app-server dies after its turn; the next one lives on.
  if (first) setTimeout(() => {{ fs.writeFileSync(marker, 'exited'); process.exit(0); }}, 100);
 }}
}});
"#, marker = serde_json::to_string(&marker.to_string_lossy()).unwrap())).unwrap();
    let ordinary = Arc::new(Owners { log: Arc::new(Mutex::new(vec![])), root: temp.path().into() });
    let (runner, captured, release) = native_support::runner();
    release.send(true).unwrap();
    let resources = native_support::resources_with_environment(
        temp.path(),
        runner,
        Arc::new(native_support::Sink::default()),
        native_support::environment(),
    );
    let starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let model: Arc<dyn ModelReservation> = Arc::new(NodeModel(resources.model.clone(), starts.clone()));
    let process = Arc::new(ProcessOwner {
        model,
        runner: resources.runner.clone(),
        authority: resources.authority.clone(),
        protocol: "codex-node",
        transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    });
    let now = "2026-12-05T20:00:00.000Z";
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let rt = NativeRuntime::new(
        store,
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(ordinary.clone())),
            quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
            ai: process.clone(),
            host: process.clone(),
            plans: process.clone(),
            actors: Arc::new(NativeActors),
            conversations: ordinary.clone(),
            queue: ordinary.clone(),
            effects: ordinary.clone(),
            artifacts: ordinary.clone(),
            receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                persistence: receipts::ReceiptStore::open(
                    temp.path(),
                    receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap(),
                )
                .unwrap(),
            }),
        },
        Arc::new(RealClock),
    );
    let context = |request: &str| AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().into(),
            profile_dir: temp.path().into(),
            home_dir: temp.path().into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: request.into(),
        now: now.into(),
    };
    let turn = |ctx: &AgentContext, prompt: &str| {
        let run = rt.admit(ctx, &json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_worker"},"goal":prompt})).unwrap().run_id;
        rt.request_tool(ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":prompt,"modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
        rt.execute(ctx, &run).unwrap();
        let settled = settle_patiently(&rt, ctx, &run);
        (run, settled)
    };
    let first_ctx = context("request_worker_first");
    let (first, settled) = turn(&first_ctx, "First turn");
    assert_eq!(rt.state(&first_ctx, &first).unwrap().try_value().unwrap()["status"], "finished");
    assert!(settled.retained, "the worker's app-server is kept for its thread");
    captured.recv_timeout(std::time::Duration::from_secs(5)).expect("the first app-server started");
    // The kept app-server dies; its helper and Job stay.
    native_support::wait_until(|| marker.is_file());
    std::thread::sleep(std::time::Duration::from_millis(500));
    release.send(true).unwrap();
    let next_ctx = context("request_worker_followup");
    let (second, _) = turn(&next_ctx, "Follow-up");
    let events = rt.store.read_run(&second).unwrap();
    let state = rt.state(&next_ctx, &second).unwrap().try_value().unwrap();
    assert!(
        !events.iter().any(|e| e.to_string().contains("codex_cli_adoption_refused")),
        "the turn was handed to the dead app-server: {state}"
    );
    assert_eq!(state["status"], "finished", "{state}");
    captured.recv_timeout(std::time::Duration::from_secs(5)).expect("a fresh app-server started for the thread");
    // The fresh app-server answered, on the thread it resumed (conversation continuity).
    assert!(
        events.iter().any(|e| e["kind"] == "evidence.added" && e["payload"].to_string().contains("answer after restart via thread/resume")),
        "{}",
        events.iter().map(|e| format!("{} {}", e["kind"], e["payload"].to_string().chars().take(400).collect::<String>())).collect::<Vec<_>>().join("
")
    );
    assert_eq!(process.transfers.load(std::sync::atomic::Ordering::SeqCst), 0, "nothing was handed to the dead app-server");
    assert_eq!(starts.load(std::sync::atomic::Ordering::SeqCst), 2, "start material, checked file by file, is asked once per started process");
    rt.revoke(&second).unwrap();
    rt.revoke(&first).unwrap();
}

/// V13 and V14 on the whole path: an agent says invented keys cut between its
/// chunks, on its answer and on its stderr. What the interface reads while it
/// writes, the final answer, the conversation, the history opened again and
/// every file on disk hold no part of one; the words around them are complete.
#[test]
fn a_key_an_agent_says_is_in_no_view_and_in_no_file() {
    let _disk = disk();
    fn files(root: &std::path::Path, found: &mut Vec<(std::path::PathBuf, Vec<u8>)>) {
        for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
            if entry.path().is_dir() {
                files(&entry.path(), found);
            } else {
                found.push((entry.path(), std::fs::read(entry.path()).unwrap()));
            }
        }
    }
    let body = |length: usize| "aB3xQ9mK2pL7vR4t".chars().cycle().take(length).collect::<String>();
    let keys: Vec<String> = [("xai-", 80), ("sk-", 48), ("AIza", 35), ("ya29.", 60), ("sk-ant-api03-", 90), ("sk-or-v1-", 64), ("ghp_", 36), ("gsk_", 52), ("hf_", 34),
        // Known only by the name before them.
        ("MY_API_KEY=", 40), ("SERVICE_TOKEN=", 40), ("CLIENT_SECRET=", 40), ("DB_PASSWORD=", 24)]
        .iter().map(|(prefix, length)| format!("{prefix}{}", body(*length))).collect();
    let mut chunks = vec!["Start. ".to_owned()];
    for (n, key) in keys.iter().enumerate() {
        let (start, end) = key.split_at([2, 6, 10, 16][n % 4]);
        chunks.push(format!("Key {n}: {start}"));
        chunks.push(format!("{end} noted. "));
    }
    chunks.push("All done.".into());
    // Eight characters of any key, wherever they start in it.
    let parts: Vec<String> = (0..16).map(|at| body(32)[at..at + 8].to_owned()).collect();
    let marks = |bytes: &[u8]| parts.iter().map(|part| bytes.windows(8).filter(|window| *window == part.as_bytes()).count()).sum::<usize>();
    assert!(marks(chunks.concat().as_bytes()) > 100, "the search finds what is there");

    for protocol in ["acp", "claude", "codex"] {
        let temp = native_support::temporary();
        let log = Arc::new(Mutex::new(vec![]));
        let ordinary = Arc::new(Owners { log: log.clone(), root: temp.path().into() });
        let (runner, _captured, release) = native_support::runner();
        release.send(true).unwrap();
        let mut environment = native_support::environment();
        environment.insert("FN3_ACP_CHUNKS".into(), json!(chunks).to_string());
        let resources = native_support::resources_with_environment(temp.path(), runner, Arc::new(native_support::Sink::default()), environment);
        let process = Arc::new(ProcessOwner {
            model: resources.model.clone(),
            runner: resources.runner.clone(),
            authority: resources.authority.clone(),
            protocol,
            transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let now = "2026-10-28T13:00:00.000Z";
        let journal = || JournalConfig { root_dir: temp.path().join("journal"), owner_id: "fixture-owner".into(), external_key: None, created_at: now.into() };
        let rt = NativeRuntime::new(
            RuntimeStore::open(journal()).unwrap(),
            RuntimeServices {
                materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(ordinary.clone())),
                quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
                ai: process.clone(),
                host: process.clone(),
                plans: process.clone(),
                actors: Arc::new(NativeActors),
                conversations: ordinary.clone(),
                queue: ordinary.clone(),
                effects: ordinary.clone(),
                artifacts: ordinary.clone(),
                receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                    persistence: receipts::ReceiptStore::open(temp.path(), receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap()).unwrap(),
                }),
            },
            Arc::new(RealClock),
        );
        let ctx = AgentContext {
            projects: codevalanche_projects::ProjectsContext {
                storage_root: temp.path().into(),
                profile_dir: temp.path().into(),
                home_dir: temp.path().into(),
                tenant_id: "tenant_fixture".into(),
                owner_id: "fixture-user".into(),
                now: now.into(),
                authorization: None,
            },
            request_id: "request_native".into(),
            now: now.into(),
        };
        let run = rt.admit(&ctx, &json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"Fixture run"})).unwrap().run_id;
        rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Fixture run","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
        rt.execute(&ctx, &run).unwrap();
        wait_settled(&rt, &ctx, &run);
        let events = rt.store.read_run(&run).unwrap();
        // Each delta is as the interface got it: looked at one by one, and joined.
        let shown: String = events.iter().filter(|e| e["kind"] == "tool.stdout")
            .filter_map(|e| serde_json::from_str::<Value>(e["payload"]["chunk"].as_str()?.trim()).ok())
            .filter(|frame| frame["format"] == "codevalanche.assistant_delta.v1")
            .filter_map(|frame| frame["text"].as_str().map(str::to_owned)).collect();
        let state = rt.state(&ctx, &run).unwrap().json_stringify();
        assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished", "{protocol}: {state}");
        let said = log.lock().unwrap().iter().filter(|line| line.starts_with("body:assistant:")).cloned().collect::<String>();
        for (view, text) in [("deltas", &shown), ("conversation", &said)] {
            assert!(text.contains("Start. ") && text.contains("All done."), "{protocol}, {view}: {text}");
            for n in 0..keys.len() {
                assert!(text.contains(&format!("Key {n}: ")), "{protocol}, {view}: {text}");
            }
            assert_eq!(text.matches(" noted. ").count(), keys.len(), "{protocol}, {view}: {text}");
        }
        rt.revoke(&run).ok();
        drop(rt);
        let again = RuntimeStore::open(journal()).unwrap();
        let reopened = json!(again.read_run(&run).unwrap()).to_string();
        drop(again);
        let views = [("deltas", shown), ("state", state), ("conversation", said), ("events", json!(events).to_string()), ("reopened", reopened)];
        for (view, text) in &views {
            println!("{protocol}: {view}: {} marks", marks(text.as_bytes()));
        }
        let mut kinds = std::collections::BTreeMap::<String, usize>::new();
        for event in &events {
            *kinds.entry(format!("{} {}", event["kind"].as_str().unwrap(), event["payload"]["kind"].as_str().unwrap_or(""))).or_default() += marks(event.to_string().as_bytes());
        }
        kinds.retain(|_, count| *count > 0);
        println!("{protocol}: marks by kind of event: {kinds:?}");
        let mut disk = Vec::new();
        files(temp.path(), &mut disk);
        assert!(disk.iter().any(|(path, bytes)| path.ends_with("events.jsonl") && !bytes.is_empty()), "{protocol}: the journal is read");
        let found: Vec<_> = disk.iter().map(|(path, bytes)| (path.file_name().unwrap().to_owned(), marks(bytes))).filter(|(_, count)| *count > 0).collect();
        println!("{protocol}: {} files, marks in {found:?}", disk.len());
        for (view, text) in &views {
            assert_eq!(marks(text.as_bytes()), 0, "{protocol}: {view}: {text}");
        }
        assert!(found.is_empty(), "{protocol}: {found:?}");
    }
}
