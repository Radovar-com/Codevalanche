//! Continue the actual FN4 conversation only after the R3 Settings login passed.
use super::*;
use crate::native_composition::{
    agents_owners_history, agents_owners_host, agents_owners_plans::*,
};
use codevalanche_agent_runtime::{
    actors::{ActorResources, RunningActor},
    ports::{
        AcquireModel, BoundUsage, LaunchMaterial, MetadataQuery, ModelAdmission, ModelChoice,
        ModelReservation, NativeAiPort,
    },
    runtime::{
        native_plans::NativePlans, plan_stores::codex_threads, ActorFactory, NativeActorPlan,
        NativeActors, NativeRuntime,
    },
    RealClock,
};
use codevalanche_ai_connections::{
    accounts::{codex_home, process},
    configured::{
        authentication::{self, Target},
        identity,
    },
    Context as AiContext, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use std::{
    fs,
    sync::Arc,
    time::{Duration, Instant},
};

#[allow(dead_code)]
#[path = "../../../native/rust/codevalanche-agent-runtime/tests/support/run_runtime.rs"]
mod host_fixture;
#[allow(dead_code)]
#[path = "../../../native/rust/codevalanche-agent-runtime/tests/support/actors.rs"]
mod process_fixture;
#[path = "../../../../tests/fixtures/fn3-agent-runtime/f7-reconnect-r3.rs"]
mod r3;

const PROMPT: &str = "F7 M14 R3: continue the accepted conversation after Settings reconnect.";
const ANSWER: &str = "fixture answer";
const MODEL: &str = "gpt-5.5";
const PERMISSION: &str = ":read-only";
const NOW: &str = "2026-11-19T17:00:00.000Z";
const THREAD: &str = "fixture-f7-r3-reconnected-thread";

struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("R3 must stay offline")
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        panic!("R3 must stay offline")
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        panic!("R3 must stay offline")
    }
}

struct OfflineCodex {
    context: AiContext,
    executable: PathBuf,
}

impl OfflineCodex {
    fn facts(&self, choice: &ModelChoice) -> ModelFacts {
        assert_eq!(
            (&*choice.driver_id, &*choice.harness_id, &*choice.model_id),
            ("codex", "codex", MODEL)
        );
        ModelFacts {
            choice: choice.clone(),
            account: json!({"accountId":"acct-a"}),
            bound_usage: BoundUsage::Unknown,
            model: Value::Null,
            connection: json!({"connectionId":choice.connection_id,"signedIn":true}),
            credential_generation: "f7-r3-synthetic-process".into(),
        }
    }
}

impl NativeAiPort for OfflineCodex {
    fn metadata(&self, _: &AgentContext, query: &MetadataQuery) -> AgentResult<ModelFacts> {
        Ok(self.facts(&query.choice))
    }

    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        assert!(request.native_default.is_none());
        let target = Target::Slot {
            slot: "codex-primary",
            connection_id: request.choice.connection_id.clone(),
        };
        // As with Fn2's configured subscription binding, resolve the real slot
        // and run its write-home selector. Only the executable is synthetic.
        let current = authentication::resolve_source(&self.context, &target)
            .expect("configured primary resolves through the new Settings state");
        assert_eq!(current.source.subject.as_deref(), Some("acct-a"));
        let home = codex_home::write_home_for_account(&self.context, &current.home, |id| {
            current.source.subject.as_deref() == Some(id)
        })
        .expect("app-owned account write home");
        let mut env = self.context.env.clone();
        codex_home::set_write_home(&mut env, &home).unwrap();
        Ok(ModelAdmission::Ready(Arc::new(OfflineReservation {
            facts: self.facts(&request.choice),
            material: LaunchMaterial {
                executable: self.executable.clone(),
                args: Vec::new(),
                environment: env,
                cwd: request.workspace.clone(),
            },
        })))
    }
}

struct OfflineReservation {
    facts: ModelFacts,
    material: LaunchMaterial,
}
impl ModelReservation for OfflineReservation {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial {
            executable: self.material.executable.clone(),
            args: args.to_vec(),
            cwd: self.material.cwd.clone(),
            environment: self.material.environment.clone(),
        })
    }
}

struct ContainedActor;
impl ActorFactory for ContainedActor {
    fn start(
        &self,
        mut resources: ActorResources,
        plan: NativeActorPlan,
    ) -> AgentResult<RunningActor> {
        let (runner, _, release) = process_fixture::runner();
        release.send(true).unwrap();
        resources.runner = runner;
        resources.authority = Arc::new(process_fixture::Authority(Arc::new(
            std::sync::atomic::AtomicBool::new(true),
        )));
        NativeActors.start(resources, plan)
    }
}

#[test]
#[ignore = "requires Sol14's approved R3 and the completed Settings phase"]
fn f7_m14_reconnect_r3_through_settings_and_send() {
    let r3 = r3::R3::open();
    let settings: Value =
        serde_json::from_slice(&fs::read(r3.witness.join("settings.json")).unwrap()).unwrap();
    let workspace = r3.manifest["workspaceId"].as_str().unwrap();
    let conversation = r3.manifest["conversationId"].as_str().unwrap();
    let old_thread = r3.manifest["nativeThreadId"].as_str().unwrap();
    let app = r3.root.join("app");
    let terminal = r3.root.join("terminal");
    let wire = r3.witness.join("child-requests.jsonl");
    let child_context = r3.witness.join("child-context.json");
    let registry = app.join("codex-threads.json");
    assert!(!wire.exists() && !child_context.exists());
    let text = |p: &Path| p.to_str().unwrap().to_owned();
    let mut env = process_fixture::environment();
    env.extend([
        ("HOME".into(), text(&terminal)),
        ("USERPROFILE".into(), text(&terminal)),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), text(&app)),
        ("FN3_FIXTURE_LOG".into(), text(&wire)),
        ("FN3_FIXTURE_F7_SESSION".into(), text(&child_context)),
        ("FN3_FIXTURE_F7_THREAD_ID".into(), THREAD.into()),
        ("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into()),
    ]);
    let accounts = AiContext::new(
        app.clone(),
        env.clone(),
        0,
        Arc::new(Offline),
        Arc::new(Offline),
    )
    .unwrap();
    let slot = identity::Env::new(accounts.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let connection = identity::read_slot(&slot, "codex-primary").unwrap();
    assert_eq!(settings["connectionId"].as_str(), Some(connection.as_str()));
    let selected = process::codex_account_home(&accounts, None);
    assert_eq!(settings["cleanHome"].as_str(), selected.to_str());
    assert_ne!(selected, r3.root.join("app/providers/codex-subscription"));
    assert!(selected.starts_with(&app));

    let ctx = AgentContext {
        projects: ProjectsContext {
            storage_root: r3.root.join("workspaces"),
            profile_dir: app,
            home_dir: terminal,
            tenant_id: "local-dev".into(),
            owner_id: "fixture-user".into(),
            now: NOW.into(),
            authorization: None,
        },
        request_id: "f7-r3-new-owner-send".into(),
        now: NOW.into(),
    };
    let scope = Fn4RunConversations
        .resolve(&ctx, workspace, Some(conversation), None)
        .unwrap();
    assert!(scope.workspace_root.starts_with(r3.root.join("workspaces")));
    let visible = codevalanche_conversations::Context::new(ctx.projects.clone());
    let earlier =
        codevalanche_conversations::messages::list(&visible, workspace, conversation).unwrap();
    assert_eq!(earlier.len(), 2);
    assert_eq!(
        (&*earlier[0].role, &*earlier[1].role),
        ("user", "assistant")
    );
    let threads = codex_threads::StoreEnv::native(env.clone());
    let previous_ids = codex_threads::home_ids(&threads, workspace, conversation).unwrap();
    assert_eq!(
        previous_ids,
        [r3.manifest["homeId"].as_str().unwrap().to_owned()]
            .into_iter()
            .collect()
    );
    assert_ne!(
        selected.to_str().and_then(codex_threads::home_id).as_ref(),
        previous_ids.iter().next()
    );

    let journal = RuntimeStore::open(JournalConfig {
        root_dir: r3.root.join("journal"),
        owner_id: "f7-etalon".into(),
        external_key: None,
        created_at: "2026-11-19T15:00:00.000Z".into(),
    })
    .unwrap();
    assert_eq!(
        journal.runtime_truth().unwrap()["verification"]["state"],
        "clean"
    );
    for row in &earlier {
        let run_id = row
            .run_id
            .as_deref()
            .expect("accepted row has a native run");
        assert!(journal
            .read_run(run_id)
            .unwrap()
            .iter()
            .any(|event| event["kind"] == "run.finished"));
    }
    agents_owners_host::bind_store(journal.clone());
    let mut services = host_fixture::fixture_services(&scope.workspace_root);
    services.conversations = Arc::new(Fn4RunConversations);
    services.ai = Arc::new(OfflineCodex {
        context: accounts,
        executable: process_fixture::fixture(),
    });
    services.actors = Arc::new(ContainedActor);
    services.plans = Arc::new(NativePlans::new(
        process_fixture::helper(),
        client_version(),
        Arc::new(ShellPlanSources {
            codex: Some(Arc::new(CodexThreads { env: threads })),
            claude: None,
            gemini: None,
            codex_runtime_version: Arc::new(|| Some("0.156.1".into())),
            engine_window: Arc::new(|_| None),
            replay: ReplaySupport::default(),
            window: agents_owners_history::window_sources(&env),
            read_history: true,
            tools: Default::default(),
            threads_read: Default::default(),
            plugins: None,
        }),
    ));
    let runtime = NativeRuntime::new(journal.clone(), services, Arc::new(RealClock));
    let choice =
        json!({"connectionId":connection,"driverId":"codex","harnessId":"codex","modelId":MODEL});
    let run = runtime.admit_owner(&ctx, &json!({
        "action":"start_run","goal":PROMPT,
        "workspace":{"id":workspace,"rootRef":format!("local:{}", scope.workspace_root.display()),"conversationId":conversation},
        "engine":{"modelChoice":choice},
    })).unwrap().run_id;
    runtime.request_tool(&ctx, &run, &json!({
        "capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":PROMPT,"modelChoice":choice,
            "nativePermission":{"contractId":"codex","value":PERMISSION,"native":{"permissions":PERMISSION}}},
    })).unwrap();
    runtime.execute(&ctx, &run).unwrap();
    let deadline = Instant::now() + Duration::from_secs(25);
    while runtime.execution_status(&ctx, &run).unwrap().running {
        assert!(Instant::now() < deadline, "R3 turn did not finish");
        std::thread::sleep(Duration::from_millis(20));
    }
    let state = runtime.state(&ctx, &run).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "finished", "{state}");
    assert!(runtime
        .execution_status(&ctx, &run)
        .unwrap()
        .publication_error
        .is_none());
    assert_eq!(
        journal.runtime_truth().unwrap()["verification"]["state"],
        "clean"
    );
    runtime.close_workspace(&ctx, workspace).unwrap();
    drop(runtime);

    let child: Value = serde_json::from_slice(&fs::read(child_context).unwrap()).unwrap();
    assert_eq!(child["args"], json!(["app-server", "--stdio"]));
    for key in ["codexHome", "desktopCodexHome"] {
        assert_eq!(child[key].as_str(), selected.to_str());
    }
    assert_eq!(
        fs::canonicalize(child["cwd"].as_str().unwrap()).unwrap(),
        fs::canonicalize(&scope.workspace_root).unwrap()
    );
    let frames: Vec<Value> = fs::read_to_string(wire)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let starts: Vec<_> = frames
        .iter()
        .filter(|f| f["method"] == "thread/start")
        .collect();
    let turns: Vec<_> = frames
        .iter()
        .filter(|f| f["method"] == "turn/start")
        .collect();
    assert_eq!((starts.len(), turns.len()), (1, 1), "{frames:?}");
    assert!(!frames.iter().any(|f| matches!(
        f["method"].as_str(),
        Some("thread/resume" | "thread/fork" | "account/login/start")
    )));
    assert_ne!(THREAD, old_thread);
    assert_eq!(turns[0]["params"]["threadId"], THREAD);
    assert_eq!(starts[0]["params"]["model"], MODEL);
    for frame in [starts[0], turns[0]] {
        assert_eq!(frame["params"]["permissions"], PERMISSION);
        assert_eq!(frame["params"]["approvalPolicy"], "on-request");
    }
    let as_history = |row: &codevalanche_conversations::messages::Message| json!({"role":row.role,"createdAt":row.created_at,"text":row.body});
    let expected = format!(
        "[Earlier conversation history]\n{}\n{}\n[End of earlier conversation history]\n\n{PROMPT}",
        as_history(&earlier[0]),
        as_history(&earlier[1])
    );
    assert_eq!(
        turns[0]["params"]["input"],
        json!([{"type":"text","text":expected,"text_elements":[]}])
    );

    let reopened = codevalanche_conversations::Context::new(ctx.projects.clone());
    let rows =
        codevalanche_conversations::messages::list(&reopened, workspace, conversation).unwrap();
    assert_eq!(rows.len(), 4);
    assert_eq!(&rows[..2], earlier.as_slice());
    for (row, (role, body)) in rows[2..]
        .iter()
        .zip([("user", PROMPT), ("assistant", ANSWER)])
    {
        assert_eq!(row.role, role);
        assert_eq!(serde_json::to_value(&row.body).unwrap(), body);
        assert_eq!(row.run_id.as_deref(), Some(run.as_str()));
        assert_eq!(row.conversation_id, conversation);
    }
    let stored: Value = serde_json::from_slice(&fs::read(registry).unwrap()).unwrap();
    assert!(stored["records"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["threadId"] == THREAD));
    println!(
        "F7 R3 thread/start=1 thread={THREAD} turn/start=1 accepted_history=2 reopened_rows={}",
        rows.len()
    );
}
