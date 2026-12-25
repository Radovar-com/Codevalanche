//! A file an agent wrote reaches the Results list, over the real desktop owners:
//! its CLI is kept for the next message, as in the running app.
//!
//! The process-wide owners bind once, so the scenario runs in its own child.
use super::*;


const CHILD: &str = "CODEVALANCHE_SYNTHETIC_RESULTS_LIST_CHILD";

/// Runs `test` again alone, as `scenario`; its printed `RESULTS_LIST ` line.
fn alone(test: &str, scenario: &str, extra: &[(&str, std::ffi::OsString)]) -> Value {
    let result = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--exact").arg(format!("{}::{test}", module_path!().split_once("::").unwrap().1)).arg("--nocapture")
        .env(CHILD, scenario).envs(extra.iter().map(|(k, v)| (k, v))).output().unwrap();
    let out = String::from_utf8_lossy(&result.stdout).into_owned();
    let line = out.lines().find_map(|l| l.split_once("RESULTS_LIST ").map(|(_, v)| v.to_owned()));
    let Some(line) = line.filter(|_| result.status.success()) else {
        panic!("control: the child {scenario} must run to its end: {out}\n{}", String::from_utf8_lossy(&result.stderr));
    };
    serde_json::from_str(&line).unwrap()
}
fn say(answer: Value) {
    println!("\nRESULTS_LIST {answer}");
}
fn scenario() -> Option<String> {
    std::env::var(CHILD).ok()
}

/// Off Windows a run starts under the supervisor built beside the agent helper.
fn supervised() {
    let supervisor = PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").expect("FN3_AGENT_HELPER required"))
        .with_file_name(format!("codevalanche-process-supervisor{}", std::env::consts::EXE_SUFFIX));
    assert!(supervisor.is_file(), "control: build codevalanche-process-supervisor beside FN3_AGENT_HELPER first");
    let _ = crate::commands::authorities::update::agent_turn_custody_control::TEST_TURN_GUARDIAN.set(supervisor);
}

struct World {
    f: Fixture,
    agent: RunScope,
    direct: RunScope,
    checkout: PathBuf,
    store: Arc<RuntimeStore>,
    _update: Arc<crate::commands::authorities::update::UpdateAuthorityImpl>,
}

/// The project folder as a Git repository with one commit.
fn repository(f: &Fixture) -> PathBuf {
    let root = dunce::canonicalize(f.ctx.projects.root(&f.manifest).unwrap()).unwrap();
    std::fs::create_dir_all(root.join("app")).unwrap();
    std::fs::write(root.join("cwd-marker.txt"), PROJECT_MARKER).unwrap();
    std::fs::write(root.join("app/cwd-marker.txt"), "repository baseline").unwrap();
    git(&root, &["init", "-q"]);
    git(&root, &["add", "cwd-marker.txt", "app/cwd-marker.txt"]);
    git(&root, &["-c", "user.name=CWD fixture", "-c", "user.email=fixture@invalid.example", "commit", "-qm", "fixture"]);
    root
}

/// The app's own database, where the engine composed below reads the project.
fn project_store(f: &Fixture) -> codevalanche_store::Store {
    let path = crate::native_composition::missions::database_path(&f.ctx.projects.profile_dir);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    codevalanche_store::Store::open(path, Default::default()).unwrap().0
}

/// The project engine as the app composes it at boot, over this profile.
fn compose(f: &Fixture, rt: &Arc<NativeRuntime>) {
    let p = &f.ctx.projects;
    let values: BTreeMap<String, String> = [("CODEVALANCHE_WORKSPACE_ROOT", &p.storage_root), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &p.profile_dir), (codevalanche_platform::HOME_KEY, &p.home_dir)]
        .into_iter().map(|(k, v)| (k.to_owned(), v.display().to_string()))
        .chain([(crate::native_composition::missions::FLAG.to_owned(), "1".to_owned())]).collect();
    assert!(crate::native_composition::missions::compose_over(&values, rt.clone()), "control: the project engine starts");
}

/// A project with one agent that has its own copy, and one ordinary chat.
fn world() -> World {
    supervised();
    let mut f = Fixture::new();
    f.ctx.projects.authorization = Some(Arc::new(crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization));
    let root = repository(&f);
    let chat = || Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
    let (coordinator, worker, ordinary) = (chat(), chat(), chat());
    let checkout = codevalanche_projects::git::owned_worktree_path(&f.ctx.projects, &f.manifest, &worker);
    std::fs::create_dir_all(checkout.parent().unwrap()).unwrap();
    make_worktree(&root, &checkout, "worker-owned", OWNED_MARKER);
    let db = project_store(&f);
    let missions = MissionsStore::new(Arc::new(db));
    missions.ensure_project(NewProject { workspace_id: f.workspace.clone(), tenant_id: f.ctx.projects.tenant_id.clone(), owner_id: f.ctx.projects.owner_id.clone(),
        coordinator_conversation_id: coordinator, model_id: None, settings: Default::default(), migrated_from: None }).unwrap();
    missions.insert_agents(vec![NewAgent { agent_id: "agent-owned".into(), workspace_id: f.workspace.clone(), conversation_id: worker.clone(), title: "Worker".into(),
        instructions: "Work".into(), state: AgentState::Idle, worktree_path: Some(checkout.display().to_string()) }]).unwrap();
    drop(missions);
    let store = open_project_journal(&f.ctx);
    let _update = install_cwd_host(&f.ctx, &store);
    let scope = |chat: &str| Fn4RunConversations.resolve(&f.ctx, &f.workspace, Some(chat), None).unwrap();
    let (agent, direct) = (scope(&worker), scope(&ordinary));
    World { f, agent, direct, checkout, store, _update }
}

/// One turn, to its end; the run's events.
fn turn(rt: &Arc<NativeRuntime>, ctx: &AgentContext, scope: &RunScope, folder: &Path, folders: &[&Path]) -> Vec<Value> {
    let run = rt.admit(ctx, &json!({"action":"start_run","workspace":scope.workspace(),"acceptedPrompt":"Work","goal":"Work"})).unwrap().run_id;
    let mut input = json!({"workspaceRoot":folder,"prompt":"Work","selectedModelId":"claude:fixture-model",
        "modelChoice":{"connectionId":"fixture","driverId":"fixture","modelId":"fixture-model","harnessId":"claude-code"},
        "nativePermission":{"contractId":"claude-code","value":"bypassPermissions","native":{"permissionMode":"bypassPermissions"}}});
    if !folders.is_empty() {
        input["executionContext"] = json!({"additionalFolderPaths":folders,"environment":null});
    }
    rt.request_tool(ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":input})).unwrap();
    rt.execute(ctx, &run).unwrap();
    wait_for_turn(rt, ctx, &run);
    let events = rt.store.read_run(&run).unwrap();
    let _ = rt.revoke(&run);
    events
}
fn runtime_with(root: &Path, store: &Arc<RuntimeStore>, ai: Arc<dyn NativeAiPort>, plans: Arc<dyn ActorPlanOwner>) -> Arc<NativeRuntime> {
    let mut services = runtime_support::fixture_services(root);
    services.host = Arc::new(crate::native_composition::agents_owners_host::LateRunHost);
    services.conversations = Arc::new(Fn4RunConversations);
    services.ai = ai;
    services.plans = plans;
    services.artifacts = Arc::new(crate::native_composition::agents_owners_artifacts::NativeTurnArtifacts);
    NativeRuntime::new(store.clone(), services, Arc::new(RealClock))
}

// ---- the file an agent wrote

/// A Claude that writes one page in its own folder and ends its turn.
const WRITER: &str = r#"
const session='11111111-1111-4111-8111-111111111111';
const send=frame=>process.stdout.write(JSON.stringify({session_id:session,...frame})+'\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const got=JSON.parse(line);
 if(got.type==='control_request')return send({type:'control_response',response:{subtype:'success',request_id:got.request_id,response:{}}});
 if(got.type!=='user')return;
 const file=require('node:path').join(process.cwd(),'raport.html');
 send({type:'system',subtype:'init',model:'fixture-model',cwd:process.cwd()});
 send({type:'assistant',message:{id:'m1',role:'assistant',model:'fixture-model',content:[{type:'tool_use',id:'toolu_1',name:'Write',input:{file_path:file,content:'<p>Report</p>'}}]}});
 require('node:fs').writeFileSync(file,'<p>Report</p>');
 send({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:'toolu_1',content:'File created'}]}});
 send({type:'assistant',message:{id:'m2',role:'assistant',model:'fixture-model',content:[{type:'text',text:'I wrote raport.html'}]}});
 send({type:'result',subtype:'success',is_error:false,num_turns:1,result:'I wrote raport.html',usage:{input_tokens:1,output_tokens:1}});
});
"#;
struct Writer { script: PathBuf, helper: Arc<Provider> }
struct WriterModel { facts: ModelFacts, cwd: PathBuf, script: PathBuf }
impl ModelReservation for WriterModel {
    fn facts(&self) -> &ModelFacts { &self.facts }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let environment = ["PATH", "SystemRoot", "TEMP", "TMP"].iter().filter_map(|k| Some(((*k).to_owned(), std::env::var(k).ok()?))).collect();
        Ok(LaunchMaterial { executable: std::env::var_os("FN3_TEST_NODE").expect("set FN3_TEST_NODE").into(), args: vec![self.script.display().to_string()], cwd: self.cwd.clone(), environment })
    }
}
impl NativeAiPort for Writer {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> { unreachable!() }
    fn acquire(&self, _: &AgentContext, r: &AcquireModel) -> AgentResult<ModelAdmission> {
        Ok(ModelAdmission::Ready(Arc::new(WriterModel { cwd: r.workspace.clone(), script: self.script.clone(), facts: ModelFacts { choice: r.choice.clone(), account: Value::Null,
            bound_usage: BoundUsage::Unknown, model: Value::Null, connection: Value::Null, credential_generation: "writer-fixture".into() } })))
    }
}

#[test]
fn a_page_an_agent_wrote_is_in_the_results_list() {
    if scenario().is_none() {
        let seen = alone("a_page_an_agent_wrote_is_in_the_results_list", "results", &[]);
        assert_eq!((&seen["answered"], &seen["onDisk"], &seen["answerInChat"]), (&json!(true), &json!(true), &json!(true)), "control: the agent wrote its page and ended its turn: {seen}");
        assert_eq!(seen["listedWithRecord"], json!(["known.html"]), "control: the list shows a page that has a record: {seen}");
        assert!(seen["listed"].as_array().unwrap().iter().any(|p| p.as_str().is_some_and(|p| p.ends_with("raport.html"))), "the page the agent wrote is not in the Results list: {seen}");
        return;
    }
    let w = world();
    let script = w.f._temp.path().join("writer.cjs");
    std::fs::write(&script, WRITER).unwrap();
    let helper = cwd_provider(Arc::default(), None, None);
    let writer = Arc::new(Writer { script, helper });
    let rt = runtime_with(&w.agent.workspace_root, &w.store, writer.clone(), writer.helper.clone());
    compose(&w.f, &rt);
    let events = turn(&rt, &w.f.ctx, &w.agent, &w.checkout, &[]);
    let names = || crate::native_route_extensions::artifacts::list(&w.f.ctx.projects, &w.f.manifest, &w.f.workspace, "").unwrap()
        .iter().map(|d| d["path"].clone()).collect::<Vec<_>>();
    // The record may be written a moment after the turn's own end.
    let deadline = Instant::now() + Duration::from_secs(5);
    while names().is_empty() && Instant::now() < deadline { std::thread::park_timeout(Duration::from_millis(50)); }
    let listed = names();
    let rows = codevalanche_conversations::messages::list_all(&codevalanche_conversations::Context::new(w.f.ctx.projects.clone()), &w.f.workspace).unwrap();
    let in_chat = serde_json::to_string(&rows).unwrap().contains("I wrote raport.html");
    // Control: the same list, once a record names a page of the project.
    std::fs::write(w.agent.workspace_root.join("known.html"), "<p>k</p>").unwrap();
    let creator = w.f.metadata_root().join(".creator");
    std::fs::create_dir_all(&creator).unwrap();
    std::fs::write(creator.join("assistant-history.json"), json!({"workspaceId": w.f.workspace, "turns": [{"id": "t1", "conversationId": w.direct.conversation_id, "prompt": "p", "summary": "s",
        "changedPaths": ["known.html"], "fileChanges": [{"path": "known.html", "changeType": "created", "previousLineCount": 0, "nextLineCount": 1, "lineDelta": 1}],
        "modelId": "m", "fallbackUsed": false, "createdAt": "2026-12-23T09:00:00.000Z"}]}).to_string()).unwrap();
    let with_record: Vec<Value> = names().into_iter().filter(|n| n == "known.html").collect();
    say(json!({"answered": events.iter().any(|e| e["kind"] == "tool.resolved"), "error": events.iter().find(|e| e["kind"] == "tool.failed").map(|e| e["payload"]["error"].clone()), "onDisk": w.checkout.join("raport.html").is_file(),
        "answerInChat": in_chat, "listed": listed, "listedWithRecord": with_record}));
}
