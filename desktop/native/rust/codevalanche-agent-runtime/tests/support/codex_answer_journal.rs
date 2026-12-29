//! Start a local protocol peer under the actual run owner. Verify both
//! the transcript write and a fresh reader of the durable run journal.
include!("run_runtime.rs");
use super::{actors::codex, support, EngineModel};
use std::sync::atomic::AtomicBool;

struct LocalTurn(Mutex<Option<(ActorResources, codex::CodexRun)>>);

impl ActorFactory for LocalTurn {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (mut local, config) = self.0.lock().unwrap().take().expect("only one start");
        local.sink = resources.sink;
        Ok(codex::spawn(local, config, 4))
    }
}

#[test]
fn the_single_completed_message_survives_reopening_without_repeating_the_prefix() {
    use super::{CodexOperation, CodexRun, CodexStartup, ThreadAction, LEASE, TAG, TOKEN};
    let world = super::world();
    let (mut env, hold) = super::admit(&world);
    let round = hold.codex_round().unwrap();
    let prefix = "Verification complete.";
    let answer = "Verification complete. Tests did NOT pass.";
    let turn = "fixture-turn";
    let lines = [
        super::turn_started(turn),
        json!({"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":turn,"itemId":"m-fixture-turn","delta":prefix}}),
        super::message(turn, Value::Null, answer),
        super::completed(turn),
    ];
    let path = world.temp.path().join("turn.jsonl");
    std::fs::write(
        &path,
        lines
            .iter()
            .map(|line| format!("{line}\n"))
            .collect::<String>(),
    )
    .unwrap();
    env.insert(
        "FN3_FIXTURE_TURN_SCRIPT".into(),
        path.to_string_lossy().into_owned(),
    );
    let workspace = world.temp.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let model = Arc::new(EngineModel {
        facts: ModelFacts {
            choice: super::choice(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: json!({}),
            connection: json!({}),
            credential_generation: "local".into(),
        },
        cwd: workspace.clone(),
        env,
        hold,
        traces: Mutex::new(Vec::new()),
    });
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let resources = ActorResources {
        accepted_material: None,
        model: model.clone(),
        authority: Arc::new(support::Authority(Arc::new(AtomicBool::new(true)))),
        runner,
        sink: Arc::new(support::Sink::default()),
    };
    let config = CodexRun {
        helper: support::helper(),
        args: vec!["codex".into()],
        initialize: json!({"clientInfo": {"name": "fixture", "version": "1"}}),
        thread: ThreadAction::Start(
            json!({"cwd": workspace, "model": TAG, "config": round.thread_config, "ephemeral": false}),
        ),
        turn: json!({"input":[{"type":"text","text":"fix the bug"}]}),
        startup: CodexStartup {
            api_key: None,
            discover_permissions: false,
            read_personal_config: false,
            fork_fallback_tools: vec![],
            local_prompt_tokens: None,
            fresh_on_missing: None,
            follow_default_model: false,
            reactions: None,
        },
        operation: CodexOperation::Turn,
        known_secrets: vec![TOKEN.into(), LEASE.into()],
        base_time_ms: 0,
        image_store: Box::new(|| {
            Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
        }),
        plugin: None,
    };
    let actor = LocalTurn(Mutex::new(Some((resources, config))));
    let (temp, runtime, ctx, id, log) = execution_fixture(Arc::new(actor), false);
    runtime.execute(&ctx, &id).unwrap();
    wait_settled(&runtime, &ctx, &id);
    assert_eq!(runtime.store.list_runs().unwrap()[0]["status"], "finished");
    let rows = log
        .lock()
        .unwrap()
        .iter()
        .filter_map(|line| line.strip_prefix("body:assistant:").map(str::to_owned))
        .collect::<Vec<_>>();
    assert_eq!(rows, [answer]);
    drop(runtime);
    model.hold.release_round();
    let reopened = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: ctx.now.clone(),
    })
    .unwrap();
    let events = reopened.read_run(&id).unwrap();
    assert_eq!(
        codevalanche_agent_runtime::kernel::validate_log(&events)["ok"],
        true
    );
    let saved = events
        .iter()
        .filter(|e| e["kind"] == "tool.resolved")
        .map(|e| e["payload"]["output"]["assistantMessage"].as_str())
        .collect::<Vec<_>>();
    assert_eq!(saved, [Some(answer)]);
}
