use super::*;
use std::{io::{Read, Write}, time::Duration};

struct Fixture {
    _root: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    release: std::sync::mpsc::SyncSender<bool>,
    address_file: std::path::PathBuf,
}
fn fixture(protocol: &'static str) -> Fixture {
    fixture_with_server_policy(protocol,false,false)
}
fn fixture_with_server_policy(protocol: &'static str,start_once:bool,announce:bool) -> Fixture {
    fixture_with_native_lock(protocol,start_once,announce,false)
}
fn fixture_with_native_lock(protocol: &'static str,start_once:bool,announce:bool,native_lock:bool) -> Fixture {
    fixture_with_extra(protocol,start_once,announce,native_lock,|_|Vec::new())
}
fn fixture_with_extra(protocol: &'static str,start_once:bool,announce:bool,native_lock:bool,extra:impl Fn(&std::path::Path)->Vec<(&'static str,String)>) -> Fixture {
    fixture_with_model(protocol, start_once, announce, native_lock, extra, |model| model)
}
fn fixture_with_model(
    protocol: &'static str, start_once: bool, announce: bool, native_lock: bool,
    extra: impl Fn(&std::path::Path) -> Vec<(&'static str, String)>,
    wrap: impl FnOnce(Arc<dyn ModelReservation>) -> Arc<dyn ModelReservation>,
) -> Fixture {
    let root = native_support::temporary();
    let ordinary = Arc::new(Owners { root: root.path().into(), log: Arc::new(Mutex::new(vec![])) });
    let (runner, _, release) = native_support::runner();
    let address_file = root.path().join("owned-http-address");
    let mut environment = native_support::environment();
    if native_lock {
        environment.insert("FN3_FIXTURE_NATIVE_THREAD_LOCK".into(), root.path().join("native-thread.lock").display().to_string());
        environment.insert("FN3_FIXTURE_NATIVE_LAUNCHES".into(), root.path().join("native-launches.txt").display().to_string());
        environment.insert("FN3_FIXTURE_LOG".into(), root.path().join("native-requests.jsonl").display().to_string());
    }
    environment.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), address_file.display().to_string());
    if start_once { environment.insert("FN3_FIXTURE_HTTP_START_ONCE".into(), "1".into()); }
    if announce { environment.insert("FN3_FIXTURE_HTTP_ANNOUNCE".into(), "1".into()); }
    environment.insert("FN3_FIXTURE_PENDING_CHUNKS".into(), "1".into());
    for (name,value) in extra(root.path()) { environment.insert(name.into(), value); }
    let resources = native_support::resources_with_environment(root.path(), runner, Arc::new(native_support::Sink::default()), environment);
    let process = Arc::new(ProcessOwner { model:wrap(resources.model), runner:resources.runner, authority:resources.authority, protocol, transfers:Arc::new(std::sync::atomic::AtomicUsize::new(0)) });
    let now = "2026-10-28T13:00:00.000Z";
    let store = RuntimeStore::open(JournalConfig { root_dir:root.path().join("journal"), owner_id:"fixture-owner".into(), external_key:None, created_at:now.into() }).unwrap();
    let rt = NativeRuntime::new(store, RuntimeServices {
        materials:Arc::new(accepted_material::AcceptedMaterialProducer::new(ordinary.clone())), quota:Arc::new(quota::QuotaService::new(ordinary.clone())),
        ai:process.clone(), host:process.clone(), plans:process, actors:Arc::new(NativeActors), conversations:Arc::new(StrangerRefused(ordinary.clone())), queue:ordinary.clone(), effects:ordinary.clone(), artifacts:ordinary,
        receipts:Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority { persistence:receipts::ReceiptStore::open(root.path(),receipts::ReceiptKey::new("fixture-service-receipt-secret-1234567890".into()).unwrap()).unwrap() }),
    }, Arc::new(RealClock));
    let ctx = AgentContext { projects:codevalanche_projects::ProjectsContext { storage_root:root.path().join("storage"), profile_dir:root.path().into(),home_dir:root.path().into(),tenant_id:"tenant_fixture".into(),owner_id:"fixture-user".into(),now:now.into(),authorization:None },request_id:"http-owner".into(),now:now.into() };
    for id in ["workspace_a", "workspace_b"] {
        let workspace = ctx.projects.workspace_dir(id).unwrap();
        std::fs::create_dir_all(workspace.join(".creator")).unwrap();
        codevalanche_projects::fs::write_json(&workspace.join(".creator/workspace.json"), &json!({"id":id,"tenantId":ctx.projects.tenant_id,"ownerId":ctx.projects.owner_id,"rootDir":workspace,"name":id,"slug":id,"templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":now,"updatedAt":now,"gitInitialized":false,"gitManagement":"codevalanche"})).unwrap();
    }
    Fixture { _root:root, rt, ctx, release, address_file }
}
/// The product's conversation owner refuses a caller who is not the run's
/// owner; the plain fixture owner authorizes anyone. This one refuses the
/// caller `STRANGER` as the product does (RV1 scenario 4).
const STRANGER:&str="someone-else";
struct StrangerRefused(Arc<Owners>);
impl StrangerRefused {
    fn check(c:&AgentContext)->AgentResult<()> {
        if c.projects.owner_id==STRANGER { Err(AgentError::new(403,"codevalanche_agent_run_caller_required","Run caller is not authorized.")) } else { Ok(()) }
    }
}
impl ConversationOwner for StrangerRefused {
    fn archive_deletions(&self,c:&AgentContext,s:&RunScope)->AgentResult<Vec<ArchiveDeletion>> { self.0.archive_deletions(c,s) }
    fn read_scope(&self,c:&AgentContext,w:&str,id:Option<&str>,key:Option<&str>)->AgentResult<RunScope> { Self::check(c)?; self.0.read_scope(c,w,id,key) }
    fn resolve(&self,c:&AgentContext,w:&str,id:Option<&str>,key:Option<&str>)->AgentResult<RunScope> { Self::check(c)?; self.0.resolve(c,w,id,key) }
    fn persist(&self,c:&AgentContext,w:&TranscriptWrite)->AgentResult<()> { self.0.persist(c,w) }
    fn conversation_gone(&self,c:&AgentContext,s:&RunScope)->AgentResult<bool> { self.0.conversation_gone(c,s) }
}
fn http(address:&str)->bool {
    let Ok(mut stream)=std::net::TcpStream::connect_timeout(&address.parse().unwrap(),Duration::from_millis(200)) else {return false};
    stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    if stream.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n").is_err(){return false}
    let mut response=String::new();
    stream.read_to_string(&mut response).is_ok() && response.ends_with("alive")
}
/// S4: a turn-scoped actor's Stop (Claude) keeps the retained CLI and what
/// started before the turn; these servers start with the CLI, so they live on
/// for at least 2 s after Stop and only closing the agent ends them.
fn turn_scoped(protocol:&str)->bool { matches!(protocol,"claude"|"codex") }
fn survives_stop(addresses:&[&str],why:&str) {
    let began=std::time::Instant::now();
    while began.elapsed()<Duration::from_secs(2) {
        for address in addresses { assert!(http(address),"{why}"); }
        std::thread::sleep(Duration::from_millis(100));
    }
}
fn run_turn(f:&Fixture,workspace:&str,conversation:&str,original_http:Option<&str>)->String {
    let assert_original = || {
        if let Some(address) = original_http {
            assert!(http(address),"the original server died during the next turn in its conversation");
        }
    };
    let mut ctx=f.ctx.clone();ctx.request_id=format!("http-{workspace}-{conversation}-{}",f.rt.store.list_runs_for_wire().unwrap().len());
    let run=f.rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":workspace,"rootRef":format!("local:{}",f._root.path().display()),"conversationId":conversation},"goal":"Start an owned service"})).unwrap().run_id;
    assert_original();
    f.rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Start an owned service","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
    // A reused Claude process consumes no new launch token. Coalesce the
    // already queued token so the next independent conversation can start.
    match f.release.try_send(true) {
        Ok(()) | Err(std::sync::mpsc::TrySendError::Full(_)) => {},
        Err(error) => panic!("fixture launch gate disconnected: {error}"),
    }
    f.rt.execute(&ctx,&run).unwrap();
    native_support::wait_until(||f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"]=="waiting_approval");
    assert_original();
    let approval=f.rt.store.read_run(&run).unwrap().into_iter().find(|e|e["kind"]=="approval.requested").unwrap()["payload"].clone();
    f.rt.approve(&ctx,&run,&json!({"approvalId":approval["approvalId"],"scope":"terminal.exec","grant":"auto"})).unwrap();
    let deadline=std::time::Instant::now()+Duration::from_secs(10);
    while f.rt.execution_status(&ctx,&run).unwrap().running {
        assert_original();
        assert!(std::time::Instant::now()<deadline,"HTTP run did not settle: {:?}; state={}; tail={:?}",f.rt.execution_status(&ctx,&run).unwrap(),f.rt.state(&ctx,&run).unwrap().try_value().unwrap(),f.rt.store.read_run(&run).unwrap().iter().rev().take(5).collect::<Vec<_>>());
        std::thread::sleep(Duration::from_millis(10));
    }
    let settled=f.rt.execution_status(&ctx,&run).unwrap();
    assert!(settled.retained && settled.publication_error.is_none(),"{settled:?}");
    assert_eq!(f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"],"finished");
    assert_original();
    run
}
fn start(f:&Fixture,workspace:&str,conversation:&str)->(String,String) {
    let old = std::fs::read_to_string(&f.address_file).unwrap_or_default();
    let run=run_turn(f,workspace,conversation,None);
    native_support::wait_until(||std::fs::read_to_string(&f.address_file).is_ok_and(|address|address!=old));
    let address=std::fs::read_to_string(&f.address_file).unwrap();
    assert!(http(&address));
    (run,address)
}

/// Real OS descendants and loopback HTTP, using deterministic protocol fixtures.
/// This proves native conversation lifetime; it does not claim a real vendor run.
fn same_conversation_turn_two_keeps_original_http(protocol:&'static str) {
    let f=fixture_with_server_policy(protocol,true,false);
    let (first,original_address)=start(&f,"workspace_a","conversation_a");
    assert!(http(&original_address),"{protocol}: turn 1 did not leave its server running");
    let second=run_turn(&f,"workspace_a","conversation_a",Some(&original_address));
    assert_ne!(first,second,"the second prompt must be a distinct native turn");
    for run in [&first,&second] {
        let state=f.rt.state(&f.ctx,run).unwrap().try_value().unwrap();
        assert_eq!(state["workspace"]["conversationId"],"conversation_a");
        assert_eq!(state["status"],"finished");
    }
    assert!(http(&original_address),"{protocol}: turn 2 completion killed turn 1's server");
    let latest_address=std::fs::read_to_string(&f.address_file).unwrap();
    assert_eq!(latest_address,original_address,"turn 2 must not start a replacement fixture server");
    let stopped=f.rt.cancel_with_outcome(&f.ctx,&second,"user Stop after second turn").unwrap();
    assert!(stopped.answer_kept,"{protocol}: Stop must preserve the completed answer");
    assert_eq!(stopped.result.unwrap().try_value().unwrap()["status"],"finished");
    if turn_scoped(protocol) {
        survives_stop(&[&original_address,&latest_address],&format!("{protocol}: Stop ended a server started before the turn (S4.5)"));
        assert!(f.rt.execution_status(&f.ctx,&second).unwrap().retained,"{protocol}: Stop dropped the retained CLI (S4.1)");
        f.rt.revoke(&second).unwrap();
        // Closing the conversation closes each of its agents: turn 2 may run in
        // a CLI of its own (the Codex fixture starts, never resumes, a thread),
        // and turn 1's CLI still holds the original server.
        let _=f.rt.revoke(&first);
    }
    native_support::wait_until(||!http(&original_address) && !http(&latest_address));
    for run in [&first,&second] {
        assert_eq!(f.rt.state(&f.ctx,run).unwrap().try_value().unwrap()["status"],"finished");
    }
}
#[test]
fn codex_same_conversation_turn_two_keeps_original_http_until_stop() {
    same_conversation_turn_two_keeps_original_http("codex");
}
#[test]
fn claude_same_conversation_turn_two_keeps_original_http_until_stop() {
    same_conversation_turn_two_keeps_original_http("claude");
}

fn observed_server_ports_are_scoped_and_stop_clears_candidates(protocol:&'static str) {
    let f=fixture_with_server_policy(protocol,false,true);
    let (first,address)=start(&f,"workspace_a","conversation_a");
    let port=address.parse::<std::net::SocketAddr>().unwrap().port();
    let ports=||f.rt.workspace_dev_server_ports(&f.ctx,"workspace_a",f._root.path()).unwrap();
    assert_eq!(ports(),vec![port],"{protocol}: completed actor output must retain its live HTTP candidate");
    let second=run_turn(&f,"workspace_a","conversation_a",Some(&address));
    let current_address=std::fs::read_to_string(&f.address_file).unwrap();
    let current_port=current_address.parse::<std::net::SocketAddr>().unwrap().port();
    let candidates=ports();
    assert!(candidates.contains(&port),"{protocol}: turn 2 dropped the first live service hint");
    assert!(candidates.contains(&current_port));
    let (_,other_address)=start(&f,"workspace_b","conversation_b");
    let other_port=other_address.parse::<std::net::SocketAddr>().unwrap().port();
    assert!(!ports().contains(&other_port),"other workspace output crossed scope");
    assert_eq!(f.rt.workspace_dev_server_ports(&f.ctx,"workspace_b",f._root.path()).unwrap(),vec![other_port]);
    let mut foreign=f.ctx.clone();foreign.projects.tenant_id="unrelated-tenant".into();
    assert!(f.rt.workspace_dev_server_ports(&foreign,"workspace_a",f._root.path()).map_or(true,|ports|ports.is_empty()));
    let mut foreign=f.ctx.clone();foreign.projects.owner_id="unrelated-actor".into();
    assert!(f.rt.workspace_dev_server_ports(&foreign,"workspace_a",f._root.path()).map_or(true,|ports|ports.is_empty()));
    let other_root=f._root.path().join("other-root");
    std::fs::create_dir_all(&other_root).unwrap();
    assert!(f.rt.workspace_dev_server_ports(&f.ctx,"workspace_a",&other_root).is_err());
    let stopped=f.rt.cancel_with_outcome(&f.ctx,&second,"user Stop observed server").unwrap();
    assert!(stopped.answer_kept);assert!(stopped.result.is_ok());
    assert!(ports().is_empty(),"Stop must remove every candidate of this conversation");
    if turn_scoped(protocol) {
        survives_stop(&[&address,&current_address],&format!("{protocol}: Stop ended a server started before the turn (S4.5)"));
        assert!(ports().is_empty(),"a stopped conversation offers no candidate while its servers live");
        assert!(f.rt.execution_status(&f.ctx,&second).unwrap().retained,"{protocol}: Stop dropped the retained CLI (S4.1)");
        f.rt.revoke(&second).unwrap();
        // Closing the conversation closes each of its agents: turn 2 may run in
        // a CLI of its own (the Codex fixture starts, never resumes, a thread),
        // and turn 1's CLI still holds the original server.
        let _=f.rt.revoke(&first);
    }
    native_support::wait_until(||!http(&address) && !http(&current_address));
    assert!(ports().is_empty(),"closing the agent must remove every candidate of this conversation");
    assert_eq!(f.rt.state(&f.ctx,&first).unwrap().try_value().unwrap()["status"],"finished");
    assert!(http(&other_address));
    f.rt.close_workspace(&f.ctx,"workspace_b").unwrap();
    assert!(f.rt.workspace_dev_server_ports(&f.ctx,"workspace_b",f._root.path()).unwrap().is_empty());
}
#[test]
fn codex_observed_server_ports_are_workspace_scoped_until_stop() {
    observed_server_ports_are_scoped_and_stop_clears_candidates("codex");
}
#[test]
fn claude_observed_server_ports_are_workspace_scoped_until_stop() {
    observed_server_ports_are_scoped_and_stop_clears_candidates("claude");
}
#[test]
fn owned_http_native_stop_and_project_close_are_scoped_and_keep_answers() {
    for protocol in ["codex","claude"] {
        let f=fixture(protocol);
        let (a,address_a)=start(&f,"workspace_a","conversation_a");
        let (_,address_other)=start(&f,"workspace_a","conversation_other");
        let (b,address_b)=start(&f,"workspace_b","conversation_b");
        // Opening and finishing other conversations leaves the first service alive.
        assert!(http(&address_a));
        let outcome=f.rt.cancel_with_outcome(&f.ctx,&a,"user Stop").unwrap();
        assert!(outcome.answer_kept);assert_eq!(outcome.result.unwrap().try_value().unwrap()["status"],"finished");
        if turn_scoped(protocol) {
            survives_stop(&[&address_a],&format!("{protocol}: Stop ended a server started before the turn (S4.5)"));
            assert!(f.rt.execution_status(&f.ctx,&a).unwrap().retained,"{protocol}: Stop dropped the retained CLI (S4.1)");
        } else {
            native_support::wait_until(||!http(&address_a));
        }
        assert!(http(&address_other));assert!(http(&address_b));
        let mut foreign=f.ctx.clone();foreign.projects.owner_id="unrelated-user".into();
        assert!(f.rt.close_workspace(&foreign,"workspace_a").is_err());
        assert!(http(&address_other));
        f.rt.close_workspace(&f.ctx,"workspace_a").unwrap();
        assert!(!http(&address_other));assert!(http(&address_b));
        // Closing the project closes the stopped conversation's agent too.
        native_support::wait_until(||!http(&address_a));
        assert_eq!(f.rt.state(&f.ctx,&a).unwrap().try_value().unwrap()["status"],"finished");
        f.rt.close_workspace(&f.ctx,"workspace_b").unwrap();
        assert!(!http(&address_b));
        assert_eq!(f.rt.state(&f.ctx,&b).unwrap().try_value().unwrap()["status"],"finished");
    }
}

#[path = "stopping_every_run.rs"]
mod stopping_every_run;

/// Two Full turns share one app-server. Moving to Ask needs one launched
/// without Full's deletion guard: the idle one ends and a fresh one
/// resumes the thread, never beside it; what the agent started keeps running.
/// Back to Full is the same step the other way. Before 1.1.90.2 that turn failed (`codex_retained_session_binding_mismatch`).
#[test]
fn codex_turn_two_uses_the_original_active_thread_writer() {
    // On Full the CLI asks nothing (`approvalPolicy: "never"`), as the real one.
    let f=fixture_with_extra("codex-full-locked",true,false,true,|_|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into())]);
    let mut runs:Vec<String>=vec![];
    for turn in 0..4 {
        let mut ctx=f.ctx.clone();ctx.request_id=format!("locked-native-turn-{turn}");
        let run=f.rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_a","rootRef":format!("local:{}",f._root.path().display()),"conversationId":"conversation_native_lock"},"goal":"Native locked writer turn"})).unwrap().run_id;
        f.rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Native locked writer turn","probePermission":if turn==2{"ask"}else{"full"},"modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
        let _=f.release.try_send(true);f.rt.execute(&ctx,&run).unwrap();
        if turn==2 {
            native_support::wait_until(|| f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"]=="waiting_approval" || !f.rt.execution_status(&ctx,&run).unwrap().running);
            assert_eq!(f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"],"waiting_approval","Full→Ask must apply the next admitted turn's mode");
            let approval=f.rt.store.read_run(&run).unwrap().into_iter().find(|event|event["kind"]=="approval.requested").unwrap()["payload"].clone();
            f.rt.approve(&ctx,&run,&json!({"approvalId":approval["approvalId"],"scope":approval["scope"],"grant":"deny"})).unwrap();
        }
        let deadline=std::time::Instant::now()+Duration::from_secs(15);
        while f.rt.execution_status(&ctx,&run).unwrap().running { assert!(std::time::Instant::now()<deadline,"native locked-writer turn {turn} did not finish: {:?}",f.rt.store.read_run(&run).unwrap().iter().map(|e|e["kind"].clone()).collect::<Vec<_>>());std::thread::sleep(Duration::from_millis(10)); }
        let state=f.rt.state(&ctx,&run).unwrap().try_value().unwrap();
        if state["status"]!="finished" {let _=f.rt.close_workspace(&ctx,"workspace_a");}
        assert_eq!(state["status"],"finished","turn {turn} of one kept Codex thread: {:?}",f.rt.store.read_run(&run).unwrap().last());
        assert_eq!(f.rt.store.read_run(&run).unwrap().iter().filter(|event|event["kind"]=="approval.requested").count(),if turn==2{1}else{0});
        let text=f.rt.store.read_run(&run).unwrap().iter().filter(|event|event["kind"]=="tool.stdout").filter_map(|event|event["payload"]["chunk"].as_str()).collect::<String>();
        // The fixture counts the turns of its own process.
        let number=if turn>=2{1}else{turn+1};
        assert!(text.contains(&format!("number-{number}")),"each turn's streamed answer must reach its own new run sink");
        if number>1 { assert!(!f.rt.store.read_run(&runs[0]).unwrap().iter().any(|event|event["payload"]["chunk"].as_str().is_some_and(|text|text.contains(&format!("number-{}",turn+1))))); }
        runs.push(run);
    }
    assert_eq!(std::fs::read_to_string(f._root.path().join("native-launches.txt")).unwrap().lines().count(),3,"both Full turns must use one physical app-server");
    let frames:Vec<Value>=std::fs::read_to_string(f._root.path().join("native-requests.jsonl")).unwrap().lines().map(|line|serde_json::from_str(line).unwrap()).collect();
    assert_eq!(frames.iter().filter(|frame|frame["method"]=="initialize").count(),3);
    assert_eq!(frames.iter().filter(|frame|frame["method"]=="thread/resume").count(),2);
    assert_eq!(frames.iter().filter(|frame|frame["method"]=="turn/start").count(),4);
    let starts=frames.iter().filter(|frame|frame["method"]=="turn/start").collect::<Vec<_>>();
    assert_eq!(starts[1]["params"]["permissions"],":danger-full-access");
    assert_eq!(starts[2]["params"]["permissions"],":read-only");
    assert_eq!(starts[2]["params"]["approvalPolicy"],"on-request");
    assert_eq!(starts[3]["params"]["permissions"],":danger-full-access");
    assert_eq!(starts[3]["params"]["approvalPolicy"],"never");
    assert!(frames.iter().any(|frame|frame["result"]["decision"]=="decline"),"Ask Deny must reach the original native writer");
    let address=std::fs::read_to_string(&f.address_file).unwrap();assert!(http(&address));
    f.rt.cancel(&f.ctx,&runs[0],"stale previous turn Stop").unwrap();assert!(http(&address),"an adopted current owner must survive stale old-run Stop");
    f.rt.cancel(&f.ctx,&runs[3],"current conversation Stop").unwrap();
    // S4: the server started with the CLI (before the turn) outlives Stop;
    // closing the agent ends it.
    survives_stop(&[&address],"codex: Stop ended a server started before the turn (S4.5)");
    // The ended app-server's containment stays with the last turn it ran.
    f.rt.revoke(&runs[3]).unwrap();f.rt.revoke(&runs[1]).unwrap();native_support::wait_until(||!http(&address));
}

/// Every way to and from Full, with a message after each move: the turn is
/// answered on the same thread, in its own mode, and each app-server that runs
/// a Full turn is asked for its deletion guard and has it trusted.
/// Before 1.1.90.2 the message after any of these moves failed
/// (`codex_retained_session_binding_mismatch`).
#[test]
fn codex_moves_to_and_from_full_in_every_direction() {
    let mut wrong=vec![];
    for modes in [["ask","full","ask"],["auto","full","auto"],["full","ask","full"],["full","auto","full"]] {
        let f=fixture_with_extra("codex-full-locked",true,false,true,|_|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into())]);
        let mut runs:Vec<String>=vec![];
        for (turn,mode) in modes.iter().enumerate() {
            let mut ctx=f.ctx.clone();ctx.request_id=format!("codex-move-{turn}");
            let run=f.rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_a","rootRef":format!("local:{}",f._root.path().display()),"conversationId":"conversation_moves"},"goal":"Moving turn"})).unwrap().run_id;
            f.rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Moving turn","probePermission":mode,"modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
            let _=f.release.try_send(true);
            let started=f.rt.execute(&ctx,&run);
            until_answered(&f,&ctx,&run,"deny");
            let status=f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"].clone();
            runs.push(run.clone());
            if status!="finished" {
                wrong.push(format!("{modes:?}, message {}: {status} {:?} {}",turn+1,started.err().map(|e|e.code),f.rt.store.read_run(&run).unwrap().last().unwrap()["payload"]));
                break;
            }
        }
        if runs.len()==modes.len() {
            let frames:Vec<Value>=std::fs::read_to_string(f._root.path().join("native-requests.jsonl")).unwrap().lines().map(|line|serde_json::from_str(line).unwrap()).collect();
            let sent:Vec<_>=frames.iter().filter(|frame|frame["method"]=="turn/start").map(|frame|frame["params"]["permissions"].as_str().unwrap()).collect();
            let expected:Vec<_>=modes.iter().map(|mode|match *mode{"ask"=>":read-only","auto"=>":workspace",_=>":danger-full-access"}).collect();
            assert_eq!(sent,expected,"{modes:?}");
            // The handshake refuses a Full app-server whose guard is not trusted.
            let guards=frames.iter().filter(|frame|frame["method"]=="hooks/list").count();
            let full=modes.iter().filter(|mode|**mode=="full").count();
            assert_eq!(guards,full,"{modes:?}");
        }
        for run in runs { let _=f.rt.revoke(&run); }
    }
    assert!(wrong.is_empty(),"{wrong:#?}");
}

/// One message of a kept Codex conversation; `more` is added to the tool input.
fn begin_kept_turn(f:&Fixture,tag:&str,more:Value)->(AgentContext,String) {
    begin_turn_in(f,"conversation_kept",tag,more)
}
fn begin_turn_in(f:&Fixture,conversation:&str,tag:&str,more:Value)->(AgentContext,String) {
    try_turn_in(f,conversation,tag,more).unwrap()
}
fn try_turn_in(f:&Fixture,conversation:&str,tag:&str,more:Value)->Result<(AgentContext,String),AgentError> {
    let mut ctx=f.ctx.clone();ctx.request_id=format!("codex-kept-{tag}");
    let run=f.rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_a","rootRef":format!("local:{}",f._root.path().display()),"conversationId":conversation},"goal":"Kept turn"}))?.run_id;
    let mut input=json!({"prompt":"Kept turn","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}});
    input.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    f.rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":input}))?;
    let _=f.release.try_send(true);
    let _=f.rt.execute(&ctx,&run);
    Ok((ctx,run))
}
fn answered(f:&Fixture,ctx:&AgentContext,run:&str,why:&str) {
    until_answered(f,ctx,run,"deny");
    let last=f.rt.store.read_run(run).unwrap().last().unwrap()["payload"].clone();
    assert_eq!(f.rt.state(ctx,run).unwrap().try_value().unwrap()["status"],"finished","{why}: {last}");
}
fn native_requests(f:&Fixture)->Vec<Value> {
    std::fs::read_to_string(f._root.path().join("native-requests.jsonl")).unwrap_or_default().lines().filter_map(|line|serde_json::from_str(line).ok()).collect()
}
fn native_launches(f:&Fixture)->usize { std::fs::read_to_string(f._root.path().join("native-launches.txt")).unwrap().lines().count() }

/// The instructions Codex gets with a conversation change (a Coordinator's new
/// goal). They go with the message, so the kept app-server takes it; when they
/// end, the model is told once.
#[test]
fn codex_gets_changed_instructions_with_the_message_on_the_kept_app_server() {
    let f=fixture_with_extra("codex-full-locked",true,false,true,|_|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into())]);
    let mut runs=vec![];
    for (turn,text) in [None,Some("goal A"),Some("goal B"),None,None].into_iter().enumerate() {
        let (ctx,run)=begin_kept_turn(&f,&format!("instructions-{turn}"),text.map_or(json!({}),|text|json!({"probeInstructions":text})));
        answered(&f,&ctx,&run,&format!("message {} with {text:?}",turn+1));
        runs.push(run);
    }
    let sent:Vec<_>=native_requests(&f).iter().filter(|frame|frame["method"]=="turn/start").map(|frame|frame["params"]["collaborationMode"]["settings"]["developer_instructions"].clone()).collect();
    assert_eq!(sent,[Value::Null,json!("goal A"),json!("goal B"),json!("The earlier collaboration_mode instructions in this conversation no longer apply."),Value::Null]);
    assert_eq!(native_launches(&f),1,"no restart for new instructions");
    for run in runs { let _=f.rt.revoke(&run); }
}

/// What only a launch passes to Codex changed (its folders, its plugins): the
/// idle app-server ends and a fresh one resumes the thread; each message is
/// sent once and what the agent started keeps running. Before, every message
/// after the change failed (`codex_retained_session_binding_mismatch`).
#[test]
fn codex_answers_after_its_launch_changes() {
    let f=fixture_with_extra("codex-full-locked",true,false,true,|_|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into())]);
    let mut runs=vec![];
    for (turn,text) in [Some("one"),Some("two"),Some("two"),None].into_iter().enumerate() {
        let (ctx,run)=begin_kept_turn(&f,&format!("launch-{turn}"),text.map_or(json!({}),|text|json!({"probeLaunch":text})));
        answered(&f,&ctx,&run,&format!("message {} with {text:?}",turn+1));
        runs.push(run);
    }
    let frames=native_requests(&f);
    assert_eq!(frames.iter().filter(|frame|frame["method"]=="turn/start").count(),4,"each message is sent once");
    let resumed:Vec<_>=frames.iter().filter(|frame|frame["method"]=="thread/resume").map(|frame|frame["params"]["config"]["probe.launch"].clone()).collect();
    assert_eq!(resumed,[json!("two"),Value::Null],"a changed launch starts again; the same one keeps the app-server");
    assert_eq!(native_launches(&f),3);
    assert!(http(&std::fs::read_to_string(&f.address_file).unwrap()),"what the agent started keeps running");
    for run in runs { let _=f.rt.revoke(&run); }
}

/// 27 Dec 2026: the same change when the app-server told to end is slow to go. The message
/// waits for the end; one that does not go at all is closed with everything it holds. Before,
/// that message failed (`codex_retained_session_binding_mismatch`), and one sent after it with
/// the first settings went to the app-server that was ending.
#[test]
fn codex_answers_after_its_launch_changes_when_its_app_server_is_slow_to_end() {
    for after in ["400","60000"] {
        let f=fixture_with_extra("codex-full-locked",true,false,true,|_|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into()),("FN3_FIXTURE_END_CLI_AFTER_MS",after.into())]);
        let mut runs=vec![];
        for (turn,text) in ["one","two","one"].into_iter().enumerate() {
            let (ctx,run)=begin_kept_turn(&f,&format!("slow-launch-{turn}"),json!({"probeLaunch":text}));
            answered(&f,&ctx,&run,&format!("{after}: message {} with {text}",turn+1));
            runs.push(run);
        }
        assert_eq!(native_requests(&f).iter().filter(|frame|frame["method"]=="turn/start").count(),3,"{after}: each message is sent once");
        assert_eq!(native_launches(&f),3,"{after}");
        for run in runs { let _=f.rt.revoke(&run); }
    }
}

#[test]
fn idle_codex_resumes_the_thread_after_project_environment_changes() {
    struct ProjectModel {
        inner: Arc<dyn ModelReservation>,
        variable: Arc<Mutex<Option<String>>>,
    }
    impl ModelReservation for ProjectModel {
        fn facts(&self) -> &ModelFacts { self.inner.facts() }
        fn assert_current(&self) -> AgentResult<()> { self.inner.assert_current() }
        fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
            let mut launch = self.inner.launch_material(args)?;
            if let Some(value) = self.variable.lock().unwrap().clone() {
                launch.environment.insert("FIXTURE_PROJECT_COLOR".into(), value);
            }
            Ok(launch)
        }
    }

    let variable = Arc::new(Mutex::new(None));
    let f = fixture_with_model(
        "codex-full-locked", true, false, true,
        |_| vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL", "1".into())],
        |inner| Arc::new(ProjectModel { inner, variable: variable.clone() }),
    );
    let mut runs = Vec::new();
    for (index, (color, launches)) in [
        (None, 1), (Some("blue"), 2), (Some("blue"), 2), (Some("green"), 3), (None, 4),
    ].into_iter().enumerate() {
        *variable.lock().unwrap() = color.map(str::to_owned);
        let tag = format!("project-environment-{index}");
        let (ctx, run) = begin_kept_turn(&f, &tag, json!({}));
        answered(&f, &ctx, &run, &tag);
        runs.push(run);
        assert_eq!(native_launches(&f), launches, "{tag}");
    }
    let frames = native_requests(&f);
    assert_eq!(frames.iter().filter(|m| m["method"] == "turn/start").count(), runs.len());
    let resumed: Vec<_> = frames.iter().filter(|m| m["method"] == "thread/resume")
        .map(|m| m["params"]["threadId"].as_str()).collect();
    assert_eq!(resumed, vec![Some("fixture-thread"); 3]);
    for run in runs { let _ = f.rt.revoke(&run); }
}

/// Stop while Codex still opens, on a new chat (`initialize`) and on an
/// earlier one (`thread/resume`): that app-server has no thread to take a later
/// message on, so it ends. Before, it stayed open unused, and on an earlier
/// chat it held the thread, so the next messages failed.
#[test]
fn codex_stopped_while_opening_ends_and_the_next_message_is_answered() {
    for method in ["initialize","thread/resume"] {
        let f=fixture_with_extra("codex-full-locked",true,false,true,|root|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into()),("FN3_FIXTURE_SILENT_ONCE",format!("{method}|{}",root.join("asked").display()))]);
        // An earlier chat: its thread exists before this app started.
        if method=="thread/resume" { std::fs::write(f._root.path().join("native-thread.lock"),"").unwrap(); }
        let (ctx,stopped)=begin_kept_turn(&f,"stopped",json!({}));
        let deadline=std::time::Instant::now()+Duration::from_secs(30);
        while !f._root.path().join("asked").is_file() { assert!(std::time::Instant::now()<deadline,"{method} was not asked");std::thread::sleep(Duration::from_millis(10)); }
        f.rt.cancel(&ctx,&stopped,"user Stop while opening").unwrap();
        until_answered(&f,&ctx,&stopped,"deny");
        assert!(!f.rt.execution_status(&ctx,&stopped).unwrap().retained,"{method}: an app-server without a thread was kept");
        let (ctx,next)=begin_kept_turn(&f,"next",json!({}));
        answered(&f,&ctx,&next,&format!("the message after a Stop at {method}"));
        assert_eq!(native_launches(&f),2,"{method}");
        assert_eq!(native_requests(&f).iter().filter(|frame|frame["method"]=="turn/start").count(),1,"{method}: the stopped message was never sent");
        let _=f.rt.revoke(&next);
    }
}

/// The Stop of an answered Full turn is not the next turn's: when the deletion
/// guard has to prove itself again (its helper file changed), the kept
/// app-server still takes the next message.
#[cfg(windows)]
#[test]
fn codex_full_takes_a_message_after_a_stop_when_its_guard_is_proven_again() {
    use std::os::windows::fs::OpenOptionsExt;
    let f=fixture_with_extra("codex-full-locked",true,false,true,|_|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into())]);
    let (ctx,first)=begin_kept_turn(&f,"guard-1",json!({}));
    answered(&f,&ctx,&first,"the first message");
    f.rt.cancel(&ctx,&first,"user Stop after the answer").unwrap();
    // FILE_WRITE_ATTRIBUTES: the helper is running.
    std::fs::File::options().access_mode(0x100).open(native_support::helper()).unwrap().set_modified(std::time::SystemTime::now()).unwrap();
    let (ctx,next)=begin_kept_turn(&f,"guard-2",json!({}));
    answered(&f,&ctx,&next,"the message after the Stop");
    assert_eq!(native_launches(&f),1,"the kept app-server took it");
    let _=f.rt.revoke(&next);
}

/// Stop after `turn/start` was sent and before Codex answered it: the turn runs
/// inside Codex but has no id yet. With the id, Codex is told to stop it and the
/// app-server stays. Before, nothing was sent and the turn went on unseen.
#[test]
fn codex_stop_before_the_turn_has_an_id_interrupts_it_once_it_has_one() {
    let f=fixture_with_extra("codex-full-locked",true,false,true,|root|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into()),("FN3_FIXTURE_INTERRUPT_KEEPS_CLI","1".into()),("FN3_FIXTURE_TURN_START_GATE",root.join("answer-turn").display().to_string())]);
    let (ctx,stopped)=stop_an_unanswered_turn(&f);
    native_support::wait_until(||f.rt.state(&ctx,&stopped).unwrap().try_value().unwrap()["status"]=="cancel_requested");
    std::fs::write(f._root.path().join("answer-turn"),"").unwrap();
    until_answered(&f,&ctx,&stopped,"deny");
    native_support::wait_until(||native_requests(&f).iter().any(|frame|frame["method"]=="turn/interrupt"));
    let interrupts:Vec<_>=native_requests(&f).into_iter().filter(|frame|frame["method"]=="turn/interrupt").map(|frame|frame["params"].clone()).collect();
    assert_eq!(interrupts,[json!({"threadId":"fixture-thread","turnId":"fixture-turn-1"})]);
    assert_eq!(f.rt.state(&ctx,&stopped).unwrap().try_value().unwrap()["status"],"cancelled");
    let (ctx,next)=begin_kept_turn(&f,"next",json!({}));
    answered(&f,&ctx,&next,"the message after the Stop");
    assert_eq!(native_launches(&f),1,"the app-server stays");
    let _=f.rt.revoke(&next);
}

/// The same Stop when Codex never answers: its app-server ends, so the turn
/// cannot go on unseen, and the next message resumes the thread in a fresh one.
#[test]
fn codex_stop_of_a_turn_that_never_gets_an_id_ends_the_app_server() {
    let f=fixture_with_extra("codex-full-locked",true,false,true,|root|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into()),("FN3_FIXTURE_INTERRUPT_KEEPS_CLI","1".into()),("FN3_FIXTURE_TURN_START_GATE",root.join("answer-turn").display().to_string())]);
    let (ctx,stopped)=stop_an_unanswered_turn(&f);
    until_answered(&f,&ctx,&stopped,"deny");
    std::fs::write(f._root.path().join("answer-turn"),"").unwrap();
    let (ctx,next)=begin_kept_turn(&f,"next",json!({}));
    answered(&f,&ctx,&next,"the message after the Stop");
    assert_eq!(native_launches(&f),2,"the silent app-server was kept");
    let _=f.rt.revoke(&next);
}
/// 27 Dec 2026: an app-server told to end takes a moment to go, and the next message went to it
/// and failed (`process_closed`). It waits for the end; one that does not go at all is closed
/// with everything it holds. Either way the message is answered, by one fresh app-server.
#[test]
fn codex_takes_a_message_after_a_stop_whose_app_server_is_slow_to_end() {
    for after in ["400","60000"] {
        let f=fixture_with_extra("codex-full-locked",true,false,true,|root|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into()),("FN3_FIXTURE_INTERRUPT_KEEPS_CLI","1".into()),("FN3_FIXTURE_END_CLI_AFTER_MS",after.into()),("FN3_FIXTURE_TURN_START_GATE",root.join("answer-turn").display().to_string())]);
        let (ctx,stopped)=stop_an_unanswered_turn(&f);
        // Five seconds for the turn's name, five for the end.
        assert!(native_support::within(Duration::from_secs(20),||!f.rt.execution_status(&ctx,&stopped).unwrap().running),"{after}: the Stop never ended");
        assert_eq!(f.rt.state(&ctx,&stopped).unwrap().try_value().unwrap()["status"],"cancelled","{after}");
        std::fs::write(f._root.path().join("answer-turn"),"").unwrap();
        let (ctx,next)=begin_kept_turn(&f,"next",json!({}));
        answered(&f,&ctx,&next,&format!("the message after an end {after} ms late"));
        assert_eq!(native_launches(&f),2,"{after}: the app-server told to end was kept");
        let _=f.rt.revoke(&next);
    }
}
/// A message sent while a stopped turn's app-server is still being ended is refused before it
/// goes anywhere, so Studio keeps it; sent again and again, the first one after the end is answered.
#[test]
fn codex_message_sent_while_a_stopped_app_server_is_ending_is_refused_whole() {
    // After the Stop: five seconds for the turn's name, then the end, 2 s late here.
    let f=fixture_with_extra("codex-full-locked",true,false,true,|root|vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into()),("FN3_FIXTURE_INTERRUPT_KEEPS_CLI","1".into()),("FN3_FIXTURE_END_CLI_AFTER_MS","2000".into()),("FN3_FIXTURE_TURN_START_GATE",root.join("answer-turn").display().to_string())]);
    let (ctx,stopped)=stop_an_unanswered_turn(&f);
    let since=std::time::Instant::now();
    let (refused,last,taken)=(std::cell::Cell::new(0),std::cell::Cell::new(Duration::ZERO),std::cell::RefCell::new(None));
    assert!(native_support::within(Duration::from_secs(20),|| {
        match try_turn_in(&f,"conversation_kept",&format!("early-{}",refused.get()),json!({})) {
            Ok(turn)=>{taken.replace(Some(turn));},
            Err(error)=>{assert_eq!((error.status,error.code.as_str()),(409,"conversation_run_already_running"));refused.set(refused.get()+1);last.set(since.elapsed());},
        }
        taken.borrow().is_some()
    }),"the Stop never ended");
    if cfg!(debug_assertions) {
        assert!(last.get()>Duration::from_secs(5),"no message was tried while the app-server was being ended: {last:?}");
    } else {
        // A release build has no late end (`end_cli_after`): there the tries reach the end of the wait for the name.
        assert!(last.get()>Duration::from_secs(4),"no message was tried while the Stop waited for the turn's name: {last:?}");
    }
    assert!(!f.rt.execution_status(&ctx,&stopped).unwrap().running,"a message was taken beside the stopping turn");
    std::fs::write(f._root.path().join("answer-turn"),"").unwrap();
    let (next_ctx,next)=taken.into_inner().unwrap();
    answered(&f,&next_ctx,&next,"the message sent again after the end");
    assert_eq!(f.rt.state(&ctx,&stopped).unwrap().try_value().unwrap()["status"],"cancelled");
    assert_eq!(native_launches(&f),2);
    assert_eq!(native_requests(&f).iter().filter(|frame|frame["method"]=="turn/start").count(),2,"the refused ones reached no app-server");
    let _=f.rt.revoke(&next);
}
/// Two Codex conversations at once: ending the silent app-server of one leaves the other's alone,
/// in the middle of its turn, and that one takes its next message too.
#[test]
fn codex_ending_one_conversations_app_server_leaves_the_other_working() {
    for after in ["400","60000"] {
        let f=fixture_with_extra("codex-full-locked",true,false,false,|root|{let at=|name:&str|root.join(name).display().to_string();vec![("FN3_FIXTURE_CLI_MODE_FAITHFUL","1".into()),("FN3_FIXTURE_INTERRUPT_KEEPS_CLI","1".into()),("FN3_FIXTURE_END_CLI_AFTER_MS",after.into()),("FN3_FIXTURE_TURN_START_GATE",at("answer-turn")),("FN3_FIXTURE_NATIVE_LAUNCHES",at("native-launches.txt")),("FN3_FIXTURE_LOG",at("native-requests.jsonl"))]});
        let started=|count:usize|native_support::wait_until(||native_requests(&f).iter().filter(|frame|frame["method"]=="turn/start").count()==count);
        let (ctx,stopped)=stop_an_unanswered_turn(&f);
        let (other_ctx,other)=begin_turn_in(&f,"conversation_other","other",json!({}));
        started(2);
        assert!(native_support::within(Duration::from_secs(20),||!f.rt.execution_status(&ctx,&stopped).unwrap().running),"{after}: the Stop never ended");
        assert!(f.rt.execution_status(&other_ctx,&other).unwrap().running,"{after}: the other conversation's turn ended with it");
        std::fs::write(f._root.path().join("answer-turn"),"").unwrap();
        answered(&f,&other_ctx,&other,&format!("{after}: the other conversation's turn"));
        assert_eq!(native_launches(&f),2,"{after}");
        let (again_ctx,again)=begin_turn_in(&f,"conversation_other","other-again",json!({"probeResume":true}));
        answered(&f,&again_ctx,&again,&format!("{after}: the other conversation's next message"));
        assert_eq!(native_launches(&f),2,"{after}: the other conversation kept its app-server");
        for run in [stopped,other,again] { let _=f.rt.revoke(&run); }
    }
}
fn stop_an_unanswered_turn(f:&Fixture)->(AgentContext,String) {
    let (ctx,run)=begin_kept_turn(f,"unanswered",json!({}));
    native_support::wait_until(||native_requests(f).iter().any(|frame|frame["method"]=="turn/start"));
    f.rt.cancel(&ctx,&run,"user Stop").unwrap();
    (ctx,run)
}

/// S4 (#07), n10 NATIV / B2-stop2 (native rule, no-kill rule): the ACP
/// family's turn answered while a process it started still runs (this server);
/// the Coordinator stops the task (`request_cancel`, as `missions.rs`). As in
/// the CLI, a Stop after the answer ends nothing the agent started; the
/// answer is kept, and only closing the agent (revoke) ends its whole Job.
fn coordinator_stop_after_answer_keeps_what_the_agent_started(protocol:&'static str) {
    let f=fixture(protocol);
    let mut ctx=f.ctx.clone();ctx.request_id=format!("n10-s4-07-{protocol}");
    let run=f.rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_a","rootRef":format!("local:{}",f._root.path().display()),"conversationId":"conversation_a"},"goal":"Start an owned service"})).unwrap().run_id;
    f.rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Start an owned service","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
    let _=f.release.try_send(true);
    f.rt.execute(&ctx,&run).unwrap();
    let deadline=std::time::Instant::now()+Duration::from_secs(15);
    loop {
        let state=f.rt.state(&ctx,&run).unwrap().try_value().unwrap();
        if state["status"]=="waiting_approval" {
            if let Some(approval)=f.rt.store.read_run(&run).unwrap().into_iter().rev().find(|e|e["kind"]=="approval.requested") {
                let _=f.rt.approve(&ctx,&run,&json!({"approvalId":approval["payload"]["approvalId"],"scope":"terminal.exec","grant":"auto"}));
            }
        }
        if !f.rt.execution_status(&ctx,&run).unwrap().running { break }
        assert!(std::time::Instant::now()<deadline,"{protocol}: the turn did not settle");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"],"finished");
    native_support::wait_until(||f.address_file.exists());
    let address=std::fs::read_to_string(&f.address_file).unwrap();
    assert!(http(&address),"{protocol}: the answered turn's server must still run");
    assert!(f.rt.execution_status(&ctx,&run).unwrap().retained,"{protocol}: the answered turn's process is held");
    let stopped=std::time::Instant::now();
    let asked=f.rt.api_action(&f.ctx,&run,&json!({"action":"request_cancel","autoCancelIfSafe":true,"reason":"missions_stop"}));
    eprintln!("n10_s4 {protocol}: Coordinator Stop answered {:?}",asked.as_ref().map(|_|"ok").map_err(|e|e.code.clone()));
    while stopped.elapsed()<Duration::from_secs(2) {
        assert!(http(&address),"{protocol}: dupa Stop-ul Coordonatorului, serverul pornit de agent trebuie sa ruleze in continuare (regula nativa, regula fara oprire)");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(f.rt.execution_status(&ctx,&run).unwrap().retained,"{protocol}: dupa Stop, procesul agentului ramane pastrat pana la inchiderea agentului (regula nativa)");
    assert_eq!(f.rt.state(&f.ctx,&run).unwrap().try_value().unwrap()["status"],"finished","raspunsul ramane (regula nativa)");
    f.rt.revoke(&run).unwrap();
    native_support::wait_until(||!http(&address));
}
#[test]
fn n10_nativ_coordinator_stop_after_answer_keeps_what_the_agent_started_acp() {
    coordinator_stop_after_answer_keeps_what_the_agent_started("acp");
}

/// S4 for Codex, whose CLI is kept between turns (like Claude): a server the
/// CLI started with it (before the turn) and one the turn started. Stop ends
/// the turn's within 2 s and keeps the CLI and the older one (S4.1, S4.5);
/// closing the agent ends everything (S4.3).
#[derive(Clone,Copy,Debug)]
enum CodexStop { Owner, Coordinator }
fn codex_stop_ends_only_the_turn(open:bool,stop:CodexStop) {
    let f=fixture_with_extra("codex",false,false,false,|root|{
        let mut extra=vec![("FN3_FIXTURE_TURN_HTTP_ADDRESS",root.join("turn-http-address").display().to_string()),("FN3_FIXTURE_INTERRUPT_KEEPS_CLI","1".into())];
        if open {
            // A turn that stays open: it streams a word and never completes.
            let script=root.join("open-turn.jsonl");
            std::fs::write(&script,r#"{"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"m","delta":"working"}}"#).unwrap();
            extra.push(("FN3_FIXTURE_TURN_SCRIPT",script.display().to_string()));
        }
        extra
    });
    let turn_file=f._root.path().join("turn-http-address");
    let run=if open {
        let mut ctx=f.ctx.clone();ctx.request_id="n10-s4-codex-open".into();
        let run=f.rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_a","rootRef":format!("local:{}",f._root.path().display()),"conversationId":"conversation_a"},"goal":"Start an owned service"})).unwrap().run_id;
        f.rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Start an owned service","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
        let _=f.release.try_send(true);
        f.rt.execute(&ctx,&run).unwrap();
        native_support::wait_until(||turn_file.exists() && f.address_file.exists());
        assert!(f.rt.execution_status(&ctx,&run).unwrap().running,"the scripted turn stays open");
        run
    } else {
        let (run,_)=start(&f,"workspace_a","conversation_a");
        run
    };
    native_support::wait_until(||std::fs::read_to_string(&turn_file).is_ok_and(|a|a.parse::<std::net::SocketAddr>().is_ok()));
    let older=std::fs::read_to_string(&f.address_file).unwrap();
    let turn=std::fs::read_to_string(&turn_file).unwrap();
    assert!(http(&older) && http(&turn),"both servers run before the Stop");
    let pressed=std::time::Instant::now();
    let answered=match stop {
        CodexStop::Owner=>f.rt.cancel_with_outcome(&f.ctx,&run,"user Stop").map(|_|"ok".to_owned()).unwrap_or_else(|e|e.code),
        CodexStop::Coordinator=>f.rt.api_action(&f.ctx,&run,&json!({"action":"request_cancel","autoCancelIfSafe":true,"reason":"missions_stop"})).map(|_|"ok".to_owned()).unwrap_or_else(|e|e.code),
    };
    std::thread::sleep(Duration::from_secs(2).saturating_sub(pressed.elapsed()));
    let (older_alive,turn_alive)=(http(&older),http(&turn));
    let retained=f.rt.execution_status(&f.ctx,&run).map(|s|s.retained).unwrap_or(false);
    eprintln!("n10_s4 codex open={open} {stop:?}: Stop answered {answered}; 2 s later older={older_alive} turn={turn_alive} cli retained={retained}");
// n10 NATIV: Stop is the CLI's interrupt; the turn's process keeps running.
    assert!(turn_alive,"codex {stop:?}: Stop ended the turn's server (n10 NATIV: nothing the agent started is ended)");
    assert!(older_alive,"codex {stop:?}: Stop ended the server started before the turn (S4.5)");
    assert!(retained,"codex {stop:?}: Stop closed the CLI kept for the conversation (S4.1)");
    f.rt.revoke(&run).unwrap();
    native_support::wait_until(||!http(&older) && !http(&turn));
}
#[test]
fn n10_s4_09_codex_stop_open_turn_keeps_the_turn_owner() { codex_stop_ends_only_the_turn(true,CodexStop::Owner); }
#[test]
fn n10_s4_10_codex_stop_open_turn_keeps_the_turn_coordinator() { codex_stop_ends_only_the_turn(true,CodexStop::Coordinator); }
#[test]
fn n10_s4_11_codex_stop_answered_turn_keeps_the_turn_owner() { codex_stop_ends_only_the_turn(false,CodexStop::Owner); }
#[test]
fn n10_s4_12_codex_stop_answered_turn_keeps_the_turn_coordinator() { codex_stop_ends_only_the_turn(false,CodexStop::Coordinator); }

/// R2-F3 (live, Windows): the Coordinator's Stop (`request_cancel`) reaches the
/// Codex actor before its intent is journaled. The actor sends `turn/interrupt`,
/// keeps the CLI (n10 NATIV) and parks; when its park is filed before
/// `run.cancel.requested`, the run must still end `cancelled`, not stay
/// "canceling" (`cancel_requested`, running) for good. `early_park` forces that
/// order (the abort lands first, as the Coordinator's escalation does);
/// without it the two race as in the app.
fn codex_coordinator_stop_ends_the_run(early_park:bool) {
    let f=fixture_with_extra("codex",false,false,false,|root|{
        let script=root.join("open-turn.jsonl");
        std::fs::write(&script,r#"{"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"m","delta":"working"}}"#).unwrap();
        vec![("FN3_FIXTURE_TURN_HTTP_ADDRESS",root.join("turn-http-address").display().to_string()),("FN3_FIXTURE_INTERRUPT_KEEPS_CLI","1".into()),("FN3_FIXTURE_TURN_SCRIPT",script.display().to_string())]
    });
    let turn_file=f._root.path().join("turn-http-address");
    let mut ctx=f.ctx.clone();ctx.request_id="r2-f3-codex-open".into();
    let run=f.rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_a","rootRef":format!("local:{}",f._root.path().display()),"conversationId":"conversation_a"},"goal":"Start an owned service"})).unwrap().run_id;
    f.rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Start an owned service","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
    let _=f.release.try_send(true);
    f.rt.execute(&ctx,&run).unwrap();
    native_support::wait_until(||turn_file.exists() && f.address_file.exists());
    assert!(f.rt.execution_status(&ctx,&run).unwrap().running,"the scripted turn stays open");
    if early_park {
        f.rt.abort_active_run(&run);
        let parked=|| f.rt.store.read_run(&run).unwrap().iter().any(|e| e["kind"]=="evidence.added" && e["payload"]["kind"]=="harness_background");
        native_support::wait_until(parked);
    }
    let answered=f.rt.api_action(&f.ctx,&run,&json!({"action":"request_cancel","autoCancelIfSafe":true,"reason":"missions_stop"}));
    assert!(answered.is_ok(),"the Coordinator's Stop was refused: {:?}",answered.err().map(|e|e.code));
    let deadline=std::time::Instant::now()+Duration::from_secs(10);
    loop {
        let status=f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"].clone();
        let running=f.rt.execution_status(&ctx,&run).unwrap().running;
        if status=="cancelled" && !running { break; }
        assert!(std::time::Instant::now()<deadline,"early_park={early_park}: the stopped run never ended: status {status}, running {running}; tail={:?}",f.rt.store.read_run(&run).unwrap().iter().rev().take(6).map(|e|e["kind"].clone()).collect::<Vec<_>>());
        std::thread::sleep(Duration::from_millis(20));
    }
    // n10 NATIV: the Stop is still the CLI's interrupt; the CLI is kept.
    assert!(f.rt.execution_status(&f.ctx,&run).unwrap().retained,"early_park={early_park}: the Stop closed the CLI");
    f.rt.revoke(&run).unwrap();
}
#[test]
fn r2_f3_codex_coordinator_stop_after_the_actor_parked_ends_the_run() { codex_coordinator_stop_ends_the_run(true); }
#[test]
fn r2_f3_codex_coordinator_stop_ends_the_run() { codex_coordinator_stop_ends_the_run(false); }

/// R2-coord (live, 1.1.69.7): the Coordinator's Claude CLI, kept from its
/// last turn, runs a turn the engine started (a wake); a stop of that turn
/// (`early_park`: the actor parked before the cancel intent was filed) must
/// end the run, and the next message must then run in the same CLI.
fn kept_cli_stopped_turn_ends_then_next_runs(protocol:&'static str,stop:CodexStop,early_park:bool) {
    let f=two_turn_fixture(protocol);
    turn(&f,"coord-1");
    let (ctx,wake)=begin_turn(&f,"coord-wake",true);
    native_support::wait_until(||f.rt.state(&ctx,&wake).unwrap().try_value().unwrap()["status"]=="waiting_approval");
    if early_park {
        f.rt.abort_active_run(&wake);
        let parked=|| f.rt.store.read_run(&wake).unwrap().iter().any(|e| e["kind"]=="evidence.added" && e["payload"]["kind"]=="harness_background");
        native_support::wait_until(parked);
    }
    let answered=press(&f,&wake,stop);
    let deadline=std::time::Instant::now()+Duration::from_secs(10);
    loop {
        let status=f.rt.state(&ctx,&wake).unwrap().try_value().unwrap()["status"].clone();
        let running=f.rt.execution_status(&ctx,&wake).unwrap().running;
        if status=="cancelled" && !running { break; }
        assert!(std::time::Instant::now()<deadline,"{protocol} {stop:?} early_park={early_park}: Stop answered {answered}; the stopped turn never ended: status {status}, running {running}; tail={:?}",f.rt.store.read_run(&wake).unwrap().iter().rev().take(8).map(|e|e["kind"].clone()).collect::<Vec<_>>());
        std::thread::sleep(Duration::from_millis(20));
    }
    let next=turn(&f,"coord-gata");
    assert_eq!(launches(&f),1,"{protocol}: the next message needed a new CLI");
    f.rt.revoke(&next).unwrap();
}
#[test]
fn r2_coord_claude_coordinator_stop_of_a_kept_cli_turn_ends_it() { kept_cli_stopped_turn_ends_then_next_runs("claude",CodexStop::Coordinator,false); }
#[test]
fn r2_coord_claude_coordinator_stop_after_park_of_a_kept_cli_turn_ends_it() { kept_cli_stopped_turn_ends_then_next_runs("claude",CodexStop::Coordinator,true); }
#[test]
fn r2_coord_claude_owner_stop_of_a_kept_cli_turn_ends_it() { kept_cli_stopped_turn_ends_then_next_runs("claude",CodexStop::Owner,false); }
#[test]
fn r2_coord_claude_owner_stop_after_park_of_a_kept_cli_turn_ends_it() { kept_cli_stopped_turn_ends_then_next_runs("claude",CodexStop::Owner,true); }

// ---------------------------------------------------------------------------
// RV1 (S4 round 3): two turns in one CLI and the attack scenarios.
// ---------------------------------------------------------------------------

/// A fixture whose CLI is kept between turns (Claude, or Codex resuming one
/// thread), where every turn starts its own server, at `turn-http-<n>`, and
/// every CLI start is one line of `launches.txt`.
fn two_turn_fixture(protocol:&'static str)->Fixture {
    fixture_with_extra(protocol,true,false,protocol.contains("locked"),|root|vec![
        ("FN3_FIXTURE_TURN_HTTP_PREFIX",root.join("turn-http-").display().to_string()),
        ("FN3_FIXTURE_INTERRUPT_KEEPS_CLI","1".into()),
        ("FN3_FIXTURE_NATIVE_LAUNCHES",root.join("launches.txt").display().to_string()),
    ])
}
fn launches(f:&Fixture)->usize { std::fs::read_to_string(f._root.path().join("launches.txt")).unwrap_or_default().lines().count() }
fn turn_server(f:&Fixture,turn:usize)->String {
    let file=f._root.path().join(format!("turn-http-{turn}"));
    native_support::wait_until(||std::fs::read_to_string(&file).is_ok_and(|a|a.parse::<std::net::SocketAddr>().is_ok()));
    let address=std::fs::read_to_string(&file).unwrap();
    native_support::wait_until(||http(&address));
    address
}
/// Starts one turn of `conversation_a`. With `ask`, a Codex turn asks before
/// its command (the Claude fixture always asks).
fn begin_turn(f:&Fixture,tag:&str,ask:bool)->(AgentContext,String) { begin_conversation(f, tag, ask, "conversation_a") }
fn begin_conversation(f:&Fixture,tag:&str,ask:bool,conversation:&str)->(AgentContext,String) {
    let mut ctx=f.ctx.clone();ctx.request_id=format!("n10-s4-{tag}");
    let run=f.rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_a","rootRef":format!("local:{}",f._root.path().display()),"conversationId":conversation},"goal":"Start an owned service"})).unwrap().run_id;
    f.rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Start an owned service","probePermission":if ask{"ask"}else{"full"},"modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
    let _=f.release.try_send(true);
    f.rt.execute(&ctx,&run).unwrap();
    (ctx,run)
}
/// Answers the turn's permission questions until it ends; it must finish.
fn settle(f:&Fixture,ctx:&AgentContext,run:&str) {
    until_answered(f,ctx,run,"auto");
    assert_eq!(f.rt.state(ctx,run).unwrap().try_value().unwrap()["status"],"finished");
}
/// Gives `grant` to each permission question, once, until the turn ends.
fn until_answered(f:&Fixture,ctx:&AgentContext,run:&str,grant:&str) {
    let answered=std::cell::RefCell::new(std::collections::BTreeSet::new());
    native_support::wait_until(|| {
        let mut answered=answered.borrow_mut();
        for event in f.rt.store.read_run(run).unwrap() {
            if event["kind"]=="approval.requested" {
                let id=event["payload"]["approvalId"].as_str().unwrap_or("").to_owned();
                let scope=event["payload"]["scope"].as_str().unwrap_or("terminal.exec").to_owned();
                if !answered.contains(&id) && f.rt.approve(ctx,run,&json!({"approvalId":id,"scope":scope,"grant":grant})).is_ok() { answered.insert(id); }
            }
        }
        !f.rt.execution_status(ctx,run).unwrap().running
    });
}
fn turn(f:&Fixture,tag:&str)->String { let (ctx,run)=begin_turn(f,tag,false); settle(f,&ctx,&run); run }
fn press(f:&Fixture,run:&str,stop:CodexStop)->String {
    match stop {
        CodexStop::Owner=>f.rt.cancel_with_outcome(&f.ctx,run,"user Stop").map(|_|"ok".to_owned()).unwrap_or_else(|e|e.code),
        CodexStop::Coordinator=>f.rt.api_action(&f.ctx,run,&json!({"action":"request_cancel","autoCancelIfSafe":true,"reason":"missions_stop"})).map(|_|"ok".to_owned()).unwrap_or_else(|e|e.code),
    }
}
fn two_s_after(pressed:std::time::Instant) { std::thread::sleep(Duration::from_secs(2).saturating_sub(pressed.elapsed())); }

/// RV1 F1: turn 1 starts A, turn 2 (same CLI) starts B; Stop on turn 2. Two
/// seconds later B is gone, while A, the CLI and its helper live: the run is
/// still held and a third turn runs in the same CLI (one launch), which only
/// a live helper and CLI can carry. Closing the agent then ends A.
fn two_turns_stop_ends_only_turn_two(protocol:&'static str) {
    let mut failures=Vec::new();
    for stop in [CodexStop::Owner,CodexStop::Coordinator] {
        let f=two_turn_fixture(protocol);
        let first=turn(&f,"two-1");
        let a=turn_server(&f,1);
        let second=turn(&f,"two-2");
        let b=turn_server(&f,2);
        assert_eq!(launches(&f),1,"{protocol}: turn 2 must run in turn 1's CLI");
        assert!(http(&a)&&http(&b),"both turns' servers run before the Stop");
        let pressed=std::time::Instant::now();
        let answered=press(&f,&second,stop);
        two_s_after(pressed);
        let (a_alive,b_alive)=(http(&a),http(&b));
        let held=f.rt.execution_status(&f.ctx,&second).map(|s|s.retained).unwrap_or(false);
        eprintln!("n10_s4 two turns {protocol} {stop:?}: Stop answered {answered}; 2 s later A={a_alive} B={b_alive} CLI held={held}");
        // n10 NATIV: Stop is the CLI's interrupt; turn 2's process keeps running.
        if !b_alive { failures.push(format!("{stop:?}: the Stop ended turn 2's process (n10 NATIV)")); }
        if !a_alive { failures.push(format!("{stop:?}: the Stop of turn 2 ended turn 1's process (S4.5)")); }
        if !held { failures.push(format!("{stop:?}: the Stop closed the CLI kept for the conversation (S4.1)")); }
        if !b_alive||!a_alive||!held { let _=f.rt.revoke(&second); let _=f.rt.revoke(&first); continue; }
        let third=turn(&f,"two-3");
        if launches(&f)!=1 { failures.push(format!("{stop:?}: the next turn needed a new CLI ({} launches): the CLI or its helper did not survive",launches(&f))); }
        if !http(&a) { failures.push(format!("{stop:?}: turn 1's process died in the next turn")); }
        f.rt.revoke(&third).unwrap();
        native_support::wait_until(||!http(&a) && !http(&b));
    }
    assert!(failures.is_empty(),"{protocol}: {}",failures.join("; "));
}
#[test]
fn n10_s4_13_two_turns_one_cli_stop_keeps_both_turns_claude() { two_turns_stop_ends_only_turn_two("claude"); }
#[test]
fn n10_s4_14_two_turns_one_cli_stop_keeps_both_turns_codex() { two_turns_stop_ends_only_turn_two("codex-full-locked"); }

/// RV1 scenario 3: the Coordinator stops a task by the id of an earlier run
/// while the CLI already works on a new turn: the new turn is not touched
/// (its process lives, it still runs and finishes), nor is the CLI.
fn stale_coordinator_stop_leaves_the_new_turn(protocol:&'static str) {
    let f=two_turn_fixture(protocol);
    // Only Full carries the session hook. The open second turn
    // needs Ask, so settle the first one under Ask as well.
    let (ctx,first)=begin_turn(&f,"stale-1",protocol=="codex-full-locked");
    settle(&f,&ctx,&first);
    let a=turn_server(&f,1);
    let (ctx,second)=begin_turn(&f,"stale-2",true);
    native_support::wait_until(||f.rt.state(&ctx,&second).unwrap().try_value().unwrap()["status"]=="waiting_approval");
    let b=turn_server(&f,2);
    let pressed=std::time::Instant::now();
    let answered=press(&f,&first,CodexStop::Coordinator);
    two_s_after(pressed);
    eprintln!("n10_s4 stale Stop {protocol}: answered {answered}; 2 s later A={} B={}",http(&a),http(&b));
    assert!(http(&b),"{protocol}: a Stop on an earlier run's id ended the new turn's process");
    assert!(http(&a),"{protocol}: a Stop on an earlier run's id ended what the CLI kept");
    assert!(f.rt.execution_status(&ctx,&second).unwrap().running,"{protocol}: a Stop on an earlier run's id stopped the new turn");
    settle(&f,&ctx,&second);
    assert_eq!(launches(&f),1,"{protocol}: the CLI was replaced");
    f.rt.revoke(&second).unwrap();
    native_support::wait_until(||!http(&a)&&!http(&b));
}
#[test]
fn n10_s4_15_stale_coordinator_stop_leaves_the_new_turn_claude() { stale_coordinator_stop_leaves_the_new_turn("claude"); }
#[test]
fn n10_s4_16_stale_coordinator_stop_leaves_the_new_turn_codex() { stale_coordinator_stop_leaves_the_new_turn("codex-full-locked"); }

/// N10 (23 Dec 2026): two agents wrote the same file, because the journal says "cancelled" from the
/// press on. Whoever gives the work to another agent reads here that the CLI has not ended the turn.
#[test]
fn a_stopped_claude_turn_is_unconfirmed_until_its_cli_ends_it_or_is_closed() {
    let seen=|f:&Fixture,run:&str|f.rt.hosted_run_observation(run).unwrap().unwrap();
    let open=|f:&Fixture|{
        let (ctx,run)=begin_turn(f,"unconfirmed",true);
        native_support::wait_until(||f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"]=="waiting_approval");
        assert!(!seen(f,&run).stop_unconfirmed);
        run
    };
    let f=fixture_with_extra("claude",true,false,false,|_|vec![("FN3_FIXTURE_INTERRUPT_IGNORED","1".into()),("FN3_FIXTURE_NO_RESULT_ON_DENY","1".into())]);
    let run=open(&f);
    assert_eq!(press(&f,&run,CodexStop::Coordinator),"ok");
    two_s_after(std::time::Instant::now());
    let after=seen(&f,&run);
    assert_eq!((after.state["status"].as_str(),after.stop_unconfirmed),(Some("cancelled"),true));
    f.rt.end_unconfirmed_stop(&run);
    native_support::wait_until(||!seen(&f,&run).stop_unconfirmed);
    // One that ends its turn confirms the Stop by itself, and is kept.
    let f=two_turn_fixture("claude");
    let run=open(&f);
    assert_eq!(press(&f,&run,CodexStop::Coordinator),"ok");
    native_support::wait_until(||!seen(&f,&run).stop_unconfirmed);
    f.rt.end_unconfirmed_stop(&run);
    two_s_after(std::time::Instant::now());
    assert!(f.rt.execution_status(&f.ctx,&run).unwrap().retained,"a confirmed Stop keeps the CLI");
    f.rt.revoke(&run).unwrap();
}

/// N10: a Stop keeps what the agent started; giving its work to another agent closes it, proven,
/// with the CLI that would have woken by itself. Another conversation's stay.
fn taking_over_closes_what_the_agent_left_running(protocol:&'static str,stopped:bool) {
    let f=two_turn_fixture(protocol);
    let first=turn(&f,"taken-1");
    // The ACP fixture starts its server with the CLI.
    let server=if protocol=="acp" {
        native_support::wait_until(||f.address_file.exists());
        std::fs::read_to_string(&f.address_file).unwrap()
    } else { turn_server(&f,1) };
    let last=if stopped {
        let (ctx,second)=begin_turn(&f,"taken-2",true);
        native_support::wait_until(||f.rt.state(&ctx,&second).unwrap().try_value().unwrap()["status"]=="waiting_approval");
        assert_eq!(press(&f,&second,CodexStop::Coordinator),"ok");
        native_support::wait_until(||!f.rt.hosted_run_observation(&second).unwrap().unwrap().running);
        second
    } else { first };
    survives_stop(&[&server],"a Stop, or the end of a turn, keeps what the agent started");
    let close=|conversation:&str|f.rt.close_conversation(&f.ctx.projects,"workspace_a",conversation,Duration::from_secs(10));
    assert!(close("conversation_b"),"nothing is open there");
    assert!(http(&server),"{protocol}: another conversation's processes were closed");
    let mut stranger=f.ctx.projects.clone();
    stranger.owner_id=STRANGER.into();
    f.rt.close_conversation(&stranger,"workspace_a","conversation_a",Duration::ZERO);
    assert!(http(&server),"{protocol}: a stranger closed it");
    assert!(close("conversation_a"),"{protocol}: proven closed");
    assert!(!http(&server),"{protocol}: it said closed and the background process still answers");
    assert!(!f.rt.execution_status(&f.ctx,&last).unwrap().retained,"{protocol}: the CLI is still kept");
    assert!(close("conversation_a"),"{protocol}: asked again");
}
#[test]
fn n10_taking_over_closes_what_a_stopped_claude_left_running() { taking_over_closes_what_the_agent_left_running("claude",true); }
#[test]
fn n10_taking_over_closes_what_a_finished_claude_left_running() { taking_over_closes_what_the_agent_left_running("claude",false); }
#[test]
fn n10_taking_over_closes_what_a_stopped_codex_left_running() { taking_over_closes_what_the_agent_left_running("codex-full-locked",true); }
#[test]
fn n10_taking_over_closes_what_a_finished_codex_left_running() { taking_over_closes_what_the_agent_left_running("codex-full-locked",false); }

#[test]
fn n10_taking_over_closes_what_a_finished_acp_agent_left_running() { taking_over_closes_what_the_agent_left_running("acp",false); }

/// N10: a turn that still works is not closed under the owner.
#[test]
fn n10_a_working_turn_is_not_closed_by_a_takeover() {
    let f=two_turn_fixture("claude");
    let (ctx,run)=begin_turn(&f,"working",true);
    native_support::wait_until(||f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"]=="waiting_approval");
    assert!(!f.rt.close_conversation(&f.ctx.projects,"workspace_a","conversation_a",Duration::from_secs(1)));
    assert!(f.rt.hosted_run_observation(&run).unwrap().unwrap().running,"the turn goes on");
    press(&f,&run,CodexStop::Coordinator);
}

/// RV1 scenario 4: a caller without the right to the run asks for the
/// Coordinator's Stop: refused, and nothing is stopped. The run's owner can.
fn unauthorized_cancel_is_refused(protocol:&'static str) {
    let f=two_turn_fixture(protocol);
    let first=turn(&f,"stranger-1");
    let a=turn_server(&f,1);
    let mut stranger=f.ctx.clone();
    stranger.projects.owner_id=STRANGER.into();
    stranger.request_id="n10-s4-stranger".into();
    let pressed=std::time::Instant::now();
    let refused=f.rt.api_action(&stranger,&first,&json!({"action":"request_cancel","autoCancelIfSafe":true,"reason":"missions_stop"}));
    two_s_after(pressed);
    eprintln!("n10_s4 stranger Stop {protocol}: {:?}; 2 s later A={}",refused.as_ref().map(|_|"ok").map_err(|e|e.code.clone()),http(&a));
    assert!(refused.is_err(),"{protocol}: a caller without the right to the run had its Stop accepted");
    assert!(http(&a),"{protocol}: a refused Stop still ended the turn's process");
    assert!(f.rt.execution_status(&f.ctx,&first).unwrap().retained,"{protocol}: a refused Stop closed the CLI");
    // The run's owner can: the same request ends the turn's process.
    let pressed=std::time::Instant::now();
    press(&f,&first,CodexStop::Coordinator);
    two_s_after(pressed);
    // n10 NATIV: the owner's Stop is accepted and keeps the turn's process and the CLI.
    assert!(http(&a),"{protocol}: the owner's Coordinator Stop ended the turn's process (n10 NATIV)");
    assert!(f.rt.execution_status(&f.ctx,&first).unwrap().retained,"{protocol}: the owner's Stop closed the CLI");
    f.rt.revoke(&first).unwrap();
}
#[test]
fn n10_s4_17_unauthorized_cancel_is_refused_claude() { unauthorized_cancel_is_refused("claude"); }
#[test]
fn n10_s4_18_unauthorized_cancel_is_refused_codex() { unauthorized_cancel_is_refused("codex-full-locked"); }

/// RV1 scenario 8: Stop three times on the same turn (owner, the Coordinator,
/// owner again): the turn's process is gone, and the repeated Stops do not
/// close the CLI: the next turn runs in it.
fn double_stop_keeps_the_cli(protocol:&'static str) {
    let f=two_turn_fixture(protocol);
    let first=turn(&f,"double-1");
    let a=turn_server(&f,1);
    let pressed=std::time::Instant::now();
    let answers=[press(&f,&first,CodexStop::Owner),press(&f,&first,CodexStop::Coordinator),press(&f,&first,CodexStop::Owner)];
    two_s_after(pressed);
    let held=f.rt.execution_status(&f.ctx,&first).map(|s|s.retained).unwrap_or(false);
    eprintln!("n10_s4 double Stop {protocol}: answered {answers:?}; 2 s later A={} held={held}",http(&a));
    assert!(http(&a),"{protocol}: three Stops ended the turn's process (n10 NATIV)");
    assert!(held,"{protocol}: a repeated Stop closed the CLI kept for the conversation");
    let second=turn(&f,"double-2");
    assert_eq!(launches(&f),1,"{protocol}: a repeated Stop made the next turn start a new CLI");
    f.rt.revoke(&second).unwrap();
}
#[test]
fn n10_s4_19_double_stop_keeps_the_cli_claude() { double_stop_keeps_the_cli("claude"); }
#[test]
fn n10_s4_20_double_stop_keeps_the_cli_codex() { double_stop_keeps_the_cli("codex-full-locked"); }

/// RV1 F2: Codex starts a thread's MCP server on its own, after the turn
/// began (measured on the real Codex 0.166.0: the server's process appears
/// after the `thread/start` answer). `before_tool`: it is up before the
/// turn's first tool; Stop ends the turn's process within 2 s and keeps the
/// MCP server and the CLI. `beside_tool`: it started while a tool of the turn
/// ran, so it cannot be told from the turn's processes: Stop closes the whole
/// containment (S4.2): nothing of the turn lives, the CLI is not kept and the
/// next turn of the conversation starts a new one.
fn codex_mcp_started_after_the_turn_began(phase:&'static str) {
    let f=fixture_with_extra("codex",false,false,false,|root|vec![
        ("FN3_FIXTURE_TURN_HTTP_ADDRESS",root.join("turn-http-address").display().to_string()),
        ("FN3_FIXTURE_INTERRUPT_KEEPS_CLI","1".into()),
        ("FN3_FIXTURE_MCP_PROCESS_ADDRESS",root.join("mcp-address").display().to_string()),
        ("FN3_FIXTURE_MCP_PHASE",phase.into()),
    ]);
    let (run,_)=start(&f,"workspace_a","conversation_a");
    let read=|name:&str|{let file=f._root.path().join(name);native_support::wait_until(||std::fs::read_to_string(&file).is_ok_and(|a|a.parse::<std::net::SocketAddr>().is_ok()));std::fs::read_to_string(&file).unwrap()};
    let (mcp,turn)=(read("mcp-address"),read("turn-http-address"));
    assert!(http(&mcp)&&http(&turn),"the MCP server and the turn's server run before the Stop");
    let pressed=std::time::Instant::now();
    let answered=press(&f,&run,CodexStop::Owner);
    two_s_after(pressed);
    let held=f.rt.execution_status(&f.ctx,&run).map(|s|s.retained).unwrap_or(false);
    let (mcp_alive,turn_alive)=(http(&mcp),http(&turn));
    eprintln!("n10_s4 codex MCP {phase}: Stop answered {answered}; 2 s later mcp={mcp_alive} turn={turn_alive} cli held={held}");
    // n10 NATIV: in both phases Stop is the CLI's interrupt: the turn's
    // server, the MCP server and the CLI all stay (S4.1/S4.2 are off).
    assert!(turn_alive,"{phase}: the Stop ended the turn's server (n10 NATIV)");
    assert!(mcp_alive,"{phase}: the Stop ended the CLI's MCP server (n10 NATIV)");
    assert!(held,"{phase}: the Stop closed the CLI kept for the conversation (n10 NATIV)");
    f.rt.revoke(&run).unwrap();
    native_support::wait_until(||!http(&mcp) && !http(&turn));
}
#[test]
fn n10_s4_22_codex_stop_keeps_an_mcp_server_started_after_the_turn_began() { codex_mcp_started_after_the_turn_began("before_tool"); }
#[test]
fn n10_s4_23_codex_stop_beside_a_starting_mcp_server_keeps_the_cli() { codex_mcp_started_after_the_turn_began("beside_tool"); }

/// RV1 level 3 (found on the real Claude Code 2.1.325): the owner's Stop on an
/// open turn keeps the CLI, which then ends the interrupted turn with its own
/// tail (cancelled tool result, "[Request interrupted…]", an error result).
/// That tail is the stopped turn's: the next turn of the same CLI must run as
/// its own and finish, instead of taking the old result as its end and
/// hanging while its real frames are filed as a turn the CLI began by itself.
fn stop_open_turn_then_next_turn_finishes(protocol:&'static str) {
    let f=two_turn_fixture(protocol);
    let (ctx,first)=begin_turn(&f,"open-1",true);
    native_support::wait_until(||f.rt.state(&ctx,&first).unwrap().try_value().unwrap()["status"]=="waiting_approval");
    let a=turn_server(&f,1);
    let pressed=std::time::Instant::now();
    let answered=press(&f,&first,CodexStop::Owner);
    two_s_after(pressed);
    let held=f.rt.execution_status(&f.ctx,&first).map(|s|s.retained).unwrap_or(false);
    eprintln!("n10_s4 open Stop then next turn {protocol}: Stop answered {answered}; 2 s later A={} held={held}",http(&a));
    assert!(http(&a),"{protocol}: the Stop ended the stopped turn's process (n10 NATIV)");
    assert!(held,"{protocol}: the Stop closed the CLI kept for the conversation");
    native_support::wait_until(||!f.rt.execution_status(&ctx,&first).unwrap().running);
    // Reuse the interrupted Ask session, without requesting a new Full transport.
    let (ctx2,second)=begin_turn(&f,"open-2",protocol=="codex-full-locked");
    settle(&f,&ctx2,&second);
    let events=f.rt.store.read_run(&second).unwrap().iter().map(Value::to_string).collect::<String>();
    assert!(!events.contains("Request interrupted"),"{protocol}: the stopped turn's tail was read as the next turn's");
    assert_eq!(launches(&f),1,"{protocol}: the next turn needed a new CLI");
    f.rt.revoke(&second).unwrap();
}
#[test]
fn n10_s4_24_stop_open_turn_then_next_turn_finishes_claude() { stop_open_turn_then_next_turn_finishes("claude"); }
#[test]
fn n10_s4_25_stop_open_turn_then_next_turn_finishes_codex() { stop_open_turn_then_next_turn_finishes("codex-full-locked"); }

// ---------------------------------------------------------------------------
// n10 NATIV (Maintainer's native rule and the no-kill rule; audit T4): Stop is the
// CLI's own interrupt (Esc in Claude Code, `turn/interrupt` in Codex). The CLI
// stays alive, and nothing the agent started is ended by the app: a server
// the agent left running in the background keeps running, as in the CLI.
// ---------------------------------------------------------------------------
fn stop_is_the_clis_own_interrupt(protocol:&'static str,open:bool) {
    let f=two_turn_fixture(protocol);
    let first=if open {
        let (ctx,run)=begin_turn(&f,"nativ-open-1",true);
        native_support::wait_until(||f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"]=="waiting_approval");
        run
    } else { turn(&f,"nativ-answered-1") };
    let a=turn_server(&f,1);
    let pressed=std::time::Instant::now();
    let answered=press(&f,&first,CodexStop::Owner);
    std::thread::sleep(Duration::from_secs(3).saturating_sub(pressed.elapsed()));
    let held=f.rt.execution_status(&f.ctx,&first).map(|s|s.retained).unwrap_or(false);
    eprintln!("n10 NATIV Stop {protocol} open={open}: answered {answered}; 3 s later A={} held={held}",http(&a));
    assert!(http(&a),"{protocol} open={open}: dupa Stop, procesul pornit de agent in fundal trebuie sa ruleze in continuare (regula nativa: Stop = Esc al CLI-ului)");
    assert!(held,"{protocol} open={open}: dupa Stop, CLI-ul trebuie sa ramana pornit (regula nativa, nu omoram munca agentului)");
    native_support::wait_until(||!f.rt.execution_status(&f.ctx,&first).unwrap().running);
    // The next turn inherits the same policy as the interrupted turn.
    let (ctx,second)=begin_turn(&f,"nativ-2",open && protocol=="codex-full-locked");
    settle(&f,&ctx,&second);
    assert_eq!(launches(&f),1,"{protocol} open={open}: urmatoarea tura trebuie sa ruleze in acelasi CLI");
    assert!(http(&a),"{protocol} open={open}: serverul din fundal traieste si dupa tura urmatoare");
    f.rt.revoke(&second).unwrap();
}
#[test]
fn n10_nativ_stop_keeps_the_cli_and_the_background_process_claude_open() { stop_is_the_clis_own_interrupt("claude",true); }
#[test]
fn n10_nativ_stop_keeps_the_cli_and_the_background_process_claude_answered() { stop_is_the_clis_own_interrupt("claude",false); }
#[test]
fn n10_nativ_stop_keeps_the_cli_and_the_background_process_codex_open() { stop_is_the_clis_own_interrupt("codex-full-locked",true); }
#[test]
fn n10_nativ_stop_keeps_the_cli_and_the_background_process_codex_answered() { stop_is_the_clis_own_interrupt("codex-full-locked",false); }

/// Exercise both sides of the race with a real process, a live HTTP child
/// and a worker lease. The fixture injects the deletion notification directly.
fn erased_chat_releases_worker(early: bool) {
    use codevalanche_agent_durable_writer::worker_leases::WorkerLeases;
    let f = two_turn_fixture("claude");
    let (ctx, id) = begin_turn(&f, "erase-active", true);
    native_support::wait_until(|| f.rt.state(&ctx, &id).unwrap().try_value().unwrap()["status"] == "waiting_approval");
    let server = turn_server(&f, 1);
    let lease = WorkerLeases::current(f.rt.store.journal_root()).unwrap().path(&id).unwrap();
    assert!(lease.try_exists().unwrap());
    let erased = || f.rt.retire_erased_conversation(&ctx.projects, "workspace_a", "conversation_a");
    if early {
        // Force delivery before the actor can publish actor_parked.
        erased();
    } else {
        let mut stranger = ctx.projects.clone();
        stranger.owner_id = "other".into();
        f.rt.retire_erased_conversation(&stranger, "workspace_a", "conversation_a");
        let mut tenant = ctx.projects.clone();
        tenant.tenant_id = "other".into();
        f.rt.retire_erased_conversation(&tenant, "workspace_a", "conversation_a");
        f.rt.retire_erased_conversation(&ctx.projects, "workspace_b", "conversation_a");
        f.rt.retire_erased_conversation(&ctx.projects, "workspace_a", "conversation_b");
    }
    assert_eq!(f.rt.cancel_conversation_runs(&ctx, "workspace_a", "conversation_a", "user"), 1);
    if !early {
        native_support::wait_until(|| !f.rt.execution_status(&ctx, &id).unwrap().running);
        assert!(f.rt.execution_status(&ctx, &id).unwrap().retained);
        assert!(http(&server) && lease.try_exists().unwrap());
        erased();
        erased();
    }
    // The actor lets go of the run just after its lease and server are gone.
    native_support::wait_until(|| !lease.try_exists().unwrap() && !http(&server) && !f.rt.execution_status(&ctx, &id).unwrap().retained);
    let events = f.rt.store.read_run(&id).unwrap();
    assert_eq!(events.iter().filter(|row| row["kind"] == "run.cancelled").count(), 1);
    assert!(!events.iter().any(|row| row["kind"] == "run.finished"));
}

#[test]
fn erased_chat_retires_an_actor_that_parks_later() {
    erased_chat_releases_worker(true);
}

#[test]
fn erased_chat_retires_only_its_already_parked_actor() {
    erased_chat_releases_worker(false);
}

// ---------------------------------------------------------------------------
// n10 NATIV / B2-stop4 (RV2b N1): the held CLI takes the next turn, as the
// native CLI does with the next message. Three turns leave one CLI.
// ---------------------------------------------------------------------------

fn three_turns_leave_one_cli(protocol:&'static str) {
    let f=two_turn_fixture(protocol);
    let runs=[turn(&f,"three-1"),turn(&f,"three-2"),turn(&f,"three-3")];
    let launched=launches(&f);
    for run in &runs { let _=f.rt.revoke(run); }
    assert_eq!(launched,1,"{protocol}: B2-stop4: trei mesaje in aceeasi conversatie lasa un singur CLI, ca in CLI-ul nativ (regula nativa); au pornit {launched}");
}
#[test]
fn n10_nativ_three_turns_of_an_acp_agent_leave_one_cli() { three_turns_leave_one_cli("acp"); }

/// drum-31 on 1.1.75 B: after one finished Claude turn the CLI stays warm (1:1
/// with its CLI), and Remove project answered project_delete_running for 120 s.
/// Settling the project before deletion now closes an agent that is only kept
/// warm; a project with no such agent, or another project, is left as it was.
#[test]
fn remove_project_closes_an_agent_only_kept_warm_after_its_turn() {
    use codevalanche_agent_runtime::runtime::lifecycle::{LifecycleNativeHost, LifecycleRuntime, NativeMutationGuard, NativeProjectGuard};
    use codevalanche_projects::registry::{ProjectLifecycleScope, ProjectLifecycleService};
    struct NoHost;
    impl LifecycleNativeHost for NoHost {
        fn reserve_project(&self, _: &codevalanche_projects::ProjectsContext, _: &ProjectLifecycleScope) -> codevalanche_projects::ProjectsResult<Box<dyn NativeProjectGuard>> { unreachable!() }
        fn reserve_mutation(&self, _: &codevalanche_projects::ProjectsContext, _: &codevalanche_projects::files::AgentMutationScope, _: &RunScope, _: &Value) -> codevalanche_projects::ProjectsResult<Box<dyn NativeMutationGuard>> { unreachable!() }
        fn liveness(&self, _: &codevalanche_projects::ProjectsContext, _: Option<&str>) -> codevalanche_projects::ProjectsResult<String> { unreachable!() }
        fn changed_files(&self, _: &codevalanche_projects::ProjectsContext, _: Option<&str>) -> codevalanche_projects::ProjectsResult<Value> { unreachable!() }
        fn stop_inventory(&self, _: &codevalanche_projects::ProjectsContext, _: Option<&str>) -> codevalanche_projects::recovery::StopInventory { unreachable!() }
        fn stop_and_prove_closure(&self, _: &codevalanche_projects::ProjectsContext, _: &str) -> codevalanche_projects::ProjectsResult<codevalanche_projects::recovery::RecoveryStopReceipt> { unreachable!() }
    }
    let f=fixture("claude");
    let (a,address_a)=start(&f,"workspace_a","conversation_a");
    let (b,address_b)=start(&f,"workspace_b","conversation_b");
    assert!(f.rt.execution_status(&f.ctx,&a).unwrap().retained,"the finished turn keeps its CLI warm");
    let lifecycle=LifecycleRuntime{runtime:f.rt.clone(),host:Arc::new(NoHost)};
    lifecycle.settle_stranded_runs(&f.ctx.projects,"workspace_none",&[]);
    assert!(http(&address_a) && http(&address_b),"a project with no agent closes nobody");
    lifecycle.settle_stranded_runs(&f.ctx.projects,"workspace_a",&[]);
    native_support::wait_until(||!http(&address_a));
    assert!(!f.rt.execution_status(&f.ctx,&a).unwrap().retained,"the warm agent of the removed project is closed");
    assert_eq!(f.rt.state(&f.ctx,&a).unwrap().try_value().unwrap()["status"],"finished","its answer is kept");
    assert!(http(&address_b),"the other project's agent stays");
    assert!(f.rt.execution_status(&f.ctx,&b).unwrap().retained);
    f.rt.close_workspace(&f.ctx,"workspace_b").unwrap();
}

#[test]
fn p27_two_simultaneous_conversations_keep_the_first_stop_and_native_frames() {
    use codevalanche_agent_runtime::runtime::run_trace;
    let rows = Arc::new(Mutex::new(Vec::new()));
    let output = rows.clone();
    let replies = Arc::new(std::sync::Condvar::new());
    let changed = replies.clone();
    run_trace::install(Arc::new(move |line| {
        let row: Value = serde_json::from_str(line).unwrap();
        if row["step"].as_str().is_some_and(|s| s.starts_with("turn_stop.")) {
            output.lock().unwrap().push(row);
            changed.notify_all();
        }
    }));
    let ready = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for (protocol, provider, conversation, press, retry) in [
            ("codex-full-locked", "codex", "conversation_a", "req_010203040506", "req_020304050607"),
            ("claude", "claude", "conversation_b", "req_abcdefabcdef", "req_abcdefabcdee"),
        ] {
            let ready = &ready;
            let replies = replies.clone();
            let rows = rows.clone();
            scope.spawn(move || {
                let f = fixture_with_extra(protocol, true, false, protocol.contains("locked"), |root| vec![
                    ("FN3_FIXTURE_INTERRUPT_KEEPS_CLI", "1".into()),
                    ("FN3_FIXTURE_LOG", root.join("native-requests.jsonl").display().to_string()),
                ]);
                let (mut ctx, run) = begin_conversation(&f, conversation, true, conversation);
                native_support::wait_until(|| f.rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"] == "waiting_approval");
                ready.fetch_add(1, std::sync::atomic::Ordering::Release);
                native_support::wait_until(|| ready.load(std::sync::atomic::Ordering::Acquire) == 2);
                ctx.request_id = press.into();
                f.rt.cancel_with_outcome(&ctx, &run, "user").unwrap().result.unwrap();
                ctx.request_id = retry.into();
                let _ = f.rt.cancel_with_outcome(&ctx, &run, "user");
                native_support::wait_until(|| !f.rt.execution_status(&ctx, &run).unwrap().running);
                // The CLI can acknowledge after the turn has already parked.
                let missing = |events: &mut Vec<Value>| !events.iter().any(|v|
                    v["step"] == "turn_stop.reply" && v["runId"] == run);
                let (mut events, _) = replies.wait_timeout_while(
                    rows.lock().unwrap(), Duration::from_secs(5), missing,
                ).unwrap();
                assert!(!missing(&mut events), "{provider}: missing Stop acknowledgement for {run}");
                drop(events);
                f.rt.revoke(&run).unwrap();
                let raw = std::fs::read_to_string(f._root.path().join("native-requests.jsonl")).unwrap();
                let frames: Vec<Value> = raw.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
                    .filter(|v| v["method"] == "turn/interrupt" || v["request"]["subtype"] == "interrupt").collect();
                assert_eq!(frames.len(), 1, "{provider}");
                let operation = if provider == "codex" {
                    assert_eq!(frames[0]["params"].as_object().unwrap().len(), 2);
                    assert!(frames[0]["params"]["threadId"].is_string() && frames[0]["params"]["turnId"].is_string());
                    "turn/interrupt"
                } else {
                    assert_eq!(frames[0]["request_id"], press);
                    "interrupt"
                };
                let rows = rows.lock().unwrap();
                let sent: Vec<_> = rows.iter().filter(|v| v["step"] == "turn_stop.provider" && v["runId"] == run).collect();
                assert_eq!(sent.len(), 1, "{provider}");
                assert_eq!(sent[0]["traceId"], press);
                assert_eq!(sent[0]["provider"], provider);
                assert_eq!(sent[0]["operation"], operation);
                assert_eq!(sent[0]["outcome"], "written");
                let replies: Vec<_> = rows.iter().filter(|v| v["step"] == "turn_stop.reply" && v["runId"] == run).collect();
                assert_eq!(replies.len(), 1, "{provider}: one acknowledgement per native interrupt");
                assert_eq!(replies[0]["traceId"], press);
                assert_eq!(replies[0]["provider"], provider);
                assert_eq!(replies[0]["operation"], operation);
                assert_eq!(replies[0]["outcome"], "accepted");
            });
        }
    });
}
