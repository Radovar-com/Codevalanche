//! What `open_turn_access` asks of Claude and Codex, for the other agents: while a
//! turn is open the project, its deletions and the account are read again from disk
//! a few times a second, not at every wake. The turn still ends within 250 ms of a
//! change made on disk and at the next wake after an in-memory one, and a command
//! of the person, a question of the agent and the prompt itself wait for a full
//! check. Every agent is a Node script that speaks its CLI's own protocol; DeepSeek
//! runs inside the app and gets a scripted model instead. Run with the FN3 helper
//! and Node of `retained_idle`.
#[path = "support/access.rs"]
mod access;
#[allow(dead_code)]
#[path = "support/deepseek_engine.rs"]
mod engine;
#[path = "support/actors.rs"]
mod support;
use access::{once_in_three, Access, Check, Script, ANSWER, LIMIT, SEEN_WITHIN};
use codevalanche_agent_runtime::{
    acp_connections::admission::{Admitted, SessionScope},
    actors::{self, *},
    muse, opencode, pi, zcode,
};
use codevalanche_deepseek_launcher::{LaunchInput, LaunchPlan};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::{Shutdown, TcpStream},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, mpsc, Arc},
    time::{Duration, Instant},
};

/// What the scripts share. `prompted`: the prompt reached the CLI. `delivered`: so
/// did anything after it. `withdraw-before-prompt`: the access is withdrawn on disk
/// while the CLI gives the answer that the prompt waits for.
const FRAMES: &str = r#"
let open=false;
const prompted=()=>{open=true;fs.writeFileSync('prompted','');};
const lastBeforePrompt=()=>{if(fs.existsSync('withdraw-before-prompt'))fs.writeFileSync('withdrawn','');};
const onFrame=take=>require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 if(open)fs.writeFileSync('delivered','');else take(JSON.parse(line));
});
"#;
const ACP: &str = r#"
const sessionId='session-1';
onFrame(({id,method})=>{
 const reply=result=>send({jsonrpc:'2.0',id,result});
 if(method==='initialize')return reply({protocolVersion:1,agentCapabilities:{},authMethods:[]});
 if(method==='session/new'){lastBeforePrompt();return reply({sessionId});}
 if(method!=='session/prompt')return;
 prompted();
 answer(text=>({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}}),
  {jsonrpc:'2.0',id:'ask',method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'call-1',title:'Write file',kind:'edit'},
   options:[{optionId:'once',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]}});
});
"#;
const GEMINI: &str = r#"
process.stdin.resume().on('end',()=>{
 prompted();
 send({type:'init',session_id:'11111111-1111-4111-8111-111111111111',model:'fixture-model'});
 answer(content=>({type:'message',role:'assistant',content,delta:true}));
});
"#;
const MUSE: &str = r#"
const sessionId='sess-muse-1',turnId='turn-1';
const event=(method,params)=>({jsonrpc:'2.0',method,params:{sessionId,...params}});
const item=fields=>event('item/started',{item:{turnId,revision:1,status:'inProgress',...fields}});
const call={toolCallId:'c1',toolName:'shell',rawArgs:'{"cmd":"ls"}'};
onFrame(({id,method,params={}})=>{
 if(id===undefined)return;
 const reply=result=>send({jsonrpc:'2.0',id,result:params.commandId===undefined?result:{...result,commandId:params.commandId}});
 if(method==='initialize')return reply({schema:{version:1,fingerprint:FINGERPRINT},experimentalApi:false,grantedCapabilities:[],serverInfo:{version:'1.4.11'},
  sessionDurability:'durable',sandboxAvailability:'available',museHome:HOME+'/muse'});
 if(method==='session/start')return reply({session:{sessionId,status:'idle',activeTurnId:null,providerId:'meta',modelId:'m1'},viewCursor:'c1'});
 if(method==='model/list'){lastBeforePrompt();return reply({models:[{providerId:'meta',modelId:'m1'}]});}
 if(method!=='turn/start')return;
 prompted();
 reply({status:'accepted',turnId,disposition:'started',startedNewTurn:true});
 send(item({itemId:'m1',kind:'agentMessage',text:''}));
 answer(delta=>event('item/delta',{itemId:'m1',field:'text',delta}),
  item({itemId:'i1',kind:'toolCall',callId:call.toolCallId,tool:call.toolName,args:call.rawArgs,approvalId:'ap1'}),
  event('approval/requested',{turnId,approvalId:'ap1',itemId:'i1',...call,currentRequirementId:{approvalId:'ap1',sourceIndex:0},subject:{kind:'shellCommand'},
   availableChoices:[{choiceId:'y',decision:'approved',scope:'once'},{choiceId:'n',decision:'denied',scope:'once'}]}));
});
"#;
const PI: &str = r#"
onFrame(({id,type})=>{
 const reply=data=>send({type:'response',id,command:type,success:true,data});
 if(type==='get_state')return reply({sessionId:'pi-1',isStreaming:false,isCompacting:false,pendingMessageCount:0,model:{provider:'openai',id:'m1'},sessionFile:HOME+'/session.jsonl'});
 if(type==='get_available_models'){lastBeforePrompt();return reply({models:[{provider:'openai',id:'m1'}]});}
 if(type!=='prompt')return;
 prompted();
 reply({disposition:'started'});
 answer(delta=>({type:'message_update',assistantMessageEvent:{type:'text_delta',delta}}),
  {type:'extension_ui_request',id:'ask',method:'confirm',title:'Run it?',message:'ls'});
});
"#;
const ZCODE: &str = r#"
const sessionId='sess_scripted_0001',turnId='turn-1';
onFrame(({id,method,params={}})=>{
 const reply=result=>send({id,result});
 if(method==='session/create'){
  const {model:{providerId,modelId},mode,thoughtLevel}=params;
  return reply({session:{sessionId,mode,model:{providerId,modelId}},settings:{thoughtLevel:{current:thoughtLevel,defaultLevel:thoughtLevel}},projection:{},messages:[]});
 }
 if(method==='session/subscribe'){lastBeforePrompt();return reply({});}
 if(method!=='session/send')return;
 const event=(type,payload)=>({method:'session/event',params:{sessionId,turnId,type,payload}});
 prompted();
 reply({});
 send(event('turn.started',{inputId:params.inputId,messageId:'user-1'}));
 answer(delta=>event('model.streaming',{kind:'text_delta',delta}),
  {id:'ask',method:'interaction/requestPermission',params:{sessionId,requestId:'request-1',toolCallId:'call-1',toolName:'Write',riskLevel:'high',reason:'A new file',input:{},
   options:[{kind:'allow_once',optionId:'once',name:'Allow once',response:{decision:'allow'}},{kind:'deny',optionId:'no',name:'Deny',response:{decision:'deny'}}]}});
});
"#;
/// OpenCode is a server: its answer is on an event feed, and a question is still
/// open when the client asks again.
const OPENCODE: &str = r#"
const sessionID='ses_fake1',messageID='msg_a1',partID='prt_1',session={id:sessionID,directory:WORK};
const permission={id:'per_1',sessionID,permission:'bash',patterns:['ls'],always:[],metadata:{cmd:'ls'}};
const event=(type,properties)=>({type,properties:{sessionID,...properties}});
let feed;
write=frames=>feed.write(frames.map(frame=>`data: ${JSON.stringify(frame)}\n\n`).join(''));
const server=require('node:http').createServer((request,response)=>{
 let body='';
 request.on('data',part=>body+=part).on('end',()=>{
  const reply=value=>{response.setHeader('content-type','application/json');response.end(JSON.stringify(value));};
  const asked=`${request.method} ${request.url}`;
  if(asked==='GET /global/health')return reply({healthy:true,version:'1.19.3'});
  if(asked==='GET /config')return reply({enabled_providers:['openai']});
  if(asked==='GET /provider')return reply({connected:['openai']});
  if(asked==='POST /session')return reply(session);
  if(asked===`GET /session/${sessionID}`){lastBeforePrompt();return reply(session);}
  if(asked==='GET /permission')return reply(fs.existsSync('ask')?[permission]:[]);
  if(asked==='GET /question')return reply([]);
  if(asked==='GET /event'){
   feed=response;
   response.writeHead(200,{'content-type':'text/event-stream'});
   return send({type:'server.connected',properties:{}});
  }
  if(asked===`POST /session/${sessionID}/abort`)return reply(true);
  if(open){fs.writeFileSync('delivered','');return reply(true);}
  if(asked!==`POST /session/${sessionID}/prompt_async`){response.statusCode=404;return reply({});}
  prompted();
  response.statusCode=204;
  response.end();
  send(event('message.updated',{info:{id:messageID,sessionID,role:'assistant',parentID:JSON.parse(body).messageID,providerID:'openai',modelID:'m1',time:{}}}));
  send(event('message.part.updated',{part:{id:partID,sessionID,messageID,type:'text',text:''}}));
  answer(delta=>event('message.part.delta',{messageID,partID,field:'text',delta}),{type:'permission.asked',properties:permission});
 });
});
server.listen(0,'127.0.0.1',()=>console.log(`opencode server listening on http://127.0.0.1:${server.address().port}`));
"#;

/// DeepSeek's model, with the marks and the beat of the scripts.
fn scripted_model(root: PathBuf) -> String {
    const BEAT: Duration = Duration::from_millis(5);
    let (listener, base) = engine::listen();
    std::thread::spawn(move || {
        let has = |mark: &str| root.join(mark).exists();
        let mark = |mark: &str| {
            let _ = std::fs::write(root.join(mark), "");
        };
        let piece = |stream: &mut TcpStream, delta: Value| {
            let chunk = json!({"choices":[{"index":0,"delta":delta}]});
            let _ = stream.write_all(format!("data: {chunk}\n\n").as_bytes());
        };
        let Some(mut stream) = engine::next_request(&listener) else { return };
        mark("prompted");
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n");
        // The agent hangs up when its turn is over.
        let mut line = stream.try_clone().unwrap();
        let (hangs_up, hung_up) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = line.read(&mut [0]);
            let _ = hangs_up.send(());
        });
        let over = || !matches!(hung_up.recv_timeout(BEAT), Err(mpsc::RecvTimeoutError::Timeout));
        let word = json!({"content":"word "});
        let silent = has("silent");
        let enough = if silent { 1 } else { 10 };
        let mut pieces = 0;
        while !has("ask") {
            if !silent {
                piece(&mut stream, word.clone());
            }
            pieces += 1;
            if pieces == enough {
                mark("answering");
            }
            if over() {
                return;
            }
        }
        if has("word-first") {
            piece(&mut stream, word);
            if over() {
                return;
            }
        }
        let command = json!({"command":"ls"}).to_string();
        piece(&mut stream, json!({"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"bash","arguments":command}}]}));
        let _ = stream.write_all(b"data: [DONE]\n\n");
        let _ = stream.shutdown(Shutdown::Write);
        // The model hears again only once the command was answered; until then the
        // question about it is with the actor.
        let (asks_again, asked_again) = mpsc::channel();
        std::thread::spawn(move || {
            if engine::next_request(&listener).is_some() {
                let _ = asks_again.send(());
            }
        });
        if asked_again.recv_timeout(BEAT * 40).is_err() {
            mark("sent");
            if asked_again.recv().is_err() {
                return;
            }
        }
        mark("delivered");
    });
    base
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Agent {
    Acp,
    AcpConnection,
    DeepSeek,
    Gemini,
    Muse,
    OpenCode,
    Pi,
    ZCode,
}
use Agent::*;
const ALL: [Agent; 8] = [Acp, AcpConnection, DeepSeek, Gemini, Muse, OpenCode, Pi, ZCode];
/// Gemini takes its prompt and nothing else: no command reaches it and it asks nothing.
const TWO_WAY: [Agent; 7] = [Acp, AcpConnection, DeepSeek, Muse, OpenCode, Pi, ZCode];
/// The agents that answer the app before their prompt, outside the app's own process.
const ANSWER_BEFORE_PROMPT: [Agent; 6] = [Acp, AcpConnection, Muse, OpenCode, Pi, ZCode];

const CONNECTION: &str = "cvconn_00000000-0000-4000-8000-000000000001";
fn scope(root: &Path) -> SessionScope {
    SessionScope {
        workspace_id: "ws-1".into(),
        conversation_id: "conv-1".into(),
        workspace_root: root.into(),
        connection_id: CONNECTION.into(),
        actor_kind: "local_user".into(),
        actor_id: "actor-1".into(),
        account_id: None,
    }
}
/// The stored connection is read again before the prompt.
fn acp_connection(root: &Path) -> Admitted {
    let user_data = root.join("user-data");
    let entry = json!({
        "schemaVersion":1,"requestId":"00000000-0000-4000-9000-000000000001","agentId":"manual:agent","label":"Agent",
        "registryRevision":null,"requestFingerprint":"a".repeat(64),"connectionId":CONNECTION,"revision":1,
        "enabledForNewRuns":true,"state":"initialized","detached":false,
        "launch":{"command":"/opt/agent","args":["--acp"],"environment":{},"credentialConnectionId":null},
        "installation":null,
        "probe":{"protocolVersion":1,"agentInfo":{"name":"x","version":"1"},"agentCapabilities":{},"authMethods":[],"observedAt":1,"sessionCreated":true},
        "error":null
    });
    std::fs::write(user_data.join("acp-connections.json"), json!({"schemaVersion":1,"entries":[entry]}).to_string()).unwrap();
    Admitted {
        connection_id: CONNECTION.into(),
        agent_id: "manual:agent".into(),
        revision: 1,
        user_data,
        command: "/opt/agent".into(),
        args: vec![],
        held: vec![],
        environment: BTreeMap::new(),
        cwd: root.into(),
        grok_own_key: false,
        credential_provider_id: None,
        authenticated_method_id: None,
        probe_auth_methods: vec![],
        probe_accepts_images: false,
        model_id: None,
        effort: None,
        mode_id: None,
        cursor: false,
        session: None,
    }
}
fn muse_admitted(root: &Path) -> muse::admission::Admitted {
    muse::admission::Admitted {
        run_id: "run".into(),
        connection_id: CONNECTION.into(),
        revision: 1,
        user_data: root.join("user-data"),
        home: root.join("home"),
        command: "/opt/agent".into(),
        args: vec![],
        environment: BTreeMap::new(),
        cwd: root.into(),
        model: None,
        secrets: vec![],
        session: scope(root),
        stored_session: None,
        session_binding: "a".repeat(64),
        session_home: root.join("home"),
    }
}
fn pi_admitted(root: &Path) -> pi::admission::Admitted {
    pi::admission::Admitted {
        run_id: "run".into(),
        connection_id: CONNECTION.into(),
        revision: 1,
        user_data: root.join("user-data"),
        home: root.join("home"),
        command: "/opt/agent".into(),
        args: vec![],
        held: vec![],
        environment: BTreeMap::new(),
        cwd: root.into(),
        native_provider_id: "openai".into(),
        model_id: None,
        secrets: vec![],
        session: scope(root),
        stored_session: None,
        session_binding: "a".repeat(64),
        session_home: root.join("home"),
    }
}
fn opencode_admitted(root: &Path) -> opencode::admission::Admitted {
    opencode::admission::Admitted {
        run_id: "run".into(),
        connection_id: CONNECTION.into(),
        revision: 1,
        user_data: root.join("user-data"),
        home: root.join("home"),
        command: "/opt/agent".into(),
        args: vec![],
        environment: BTreeMap::new(),
        cwd: root.into(),
        native_provider_id: "openai".into(),
        installation_version: "1.19.3".into(),
        server_password: "0123456789abcdef".repeat(4),
        model_id: None,
        effort: None,
        secrets: vec![],
        session: scope(root),
        stored_session: None,
        session_binding: "a".repeat(64),
        session_home: root.join("home"),
    }
}
fn zcode_admitted(root: &Path) -> zcode::admission::Admitted {
    let bundle = root.join("zcode.cjs");
    std::fs::write(&bundle, "").unwrap();
    let installation = zcode::install::Installation {
        ready: true,
        bundle_path: bundle,
        provider_config_path: root.join("config.json"),
        builtin_provider_config_path: root.join("zcode-builtin.json"),
        version: "0.16.9".into(),
        from_bundle: true,
        runtime: None,
        reason: None,
    };
    let input = json!({"workspaceRoot":root,"prompt":"test","selectedModelId":"zai-plan:glm-5.2",
        "nativePermission":{"contractId":"zcode","value":"edit","native":{"mode":"edit"}}});
    let policy = json!({"workspace":{"id":"project","conversationId":"conversation","rootRef":format!("local:{}", root.display())},
        "modelChoice":{"connectionId":zcode::admission::expected_connection_id(),"driverId":"zai-plan","harnessId":"zcode","modelId":"glm-5.2"}});
    let env = BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), root.join("user-data").to_string_lossy().into_owned())]);
    zcode::admission::admit(
        &zcode::admission::Request { input: &input, policy_context: &policy, run_id: Some("run"), workspace: root, env: &env },
        &|| installation.clone(),
        &|_| Ok("synthetic-zcode-key-0001".to_owned()),
    )
    .unwrap_or_else(|refusal| panic!("{refusal:?}"))
}

struct Turn {
    agent: Agent,
    root: tempfile::TempDir,
    access: Arc<Access>,
    sink: Arc<support::Sink>,
    actor: RunningActor,
}
impl Turn {
    fn open(agent: Agent, marks: &[&str]) -> Self {
        let temp = support::temporary();
        let root = temp.path();
        for folder in ["home", "user-data"] {
            std::fs::create_dir(root.join(folder)).unwrap();
        }
        for mark in marks {
            std::fs::write(root.join(mark), "").unwrap();
        }
        let body = match agent {
            Acp | AcpConnection => ACP,
            DeepSeek => "",
            Gemini => GEMINI,
            Muse => MUSE,
            OpenCode => OPENCODE,
            Pi => PI,
            ZCode => ZCODE,
        };
        let (work, home, fingerprint) = (json!(root), json!(root.join("home")), json!(muse::client::FINGERPRINT));
        let script = root.join("cli.cjs");
        std::fs::write(&script, format!("const WORK={work},HOME={home},FINGERPRINT={fingerprint};{ANSWER}{FRAMES}{body}")).unwrap();
        let (runner, _captured, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let access = Access::new(root);
        let base = support::resources(root, runner, sink.clone());
        let resources = ActorResources {
            authority: access.clone(),
            model: Arc::new(Script(base.model.clone(), script, access.clone())),
            ..base
        };
        let (helper, prompt, run_id) = (support::helper(), "test".to_owned(), "run".to_owned());
        let initialize = json!({"protocolVersion":1,"clientCapabilities":{}});
        let session = json!({"cwd":root,"mcpServers":[]});
        let words = json!({"prompt":[{"type":"text","text":"test"}]});
        let actor = match agent {
            Acp => actors::acp::spawn(resources, actors::acp::AcpRun { helper, args: vec![], initialize, session, prompt: words }, 4),
            AcpConnection => actors::acp_connection::spawn(
                resources,
                actors::acp_connection::AcpConnectionRun {
                    project_full_access: false,
                    helper,
                    admitted: acp_connection(root),
                    prompt,
                    run_id,
                    client_version: "1.0.0".into(),
                    resume: None,
                    mcp: None,
                    plugin_servers: json!({}),
                },
                4,
            ),
            DeepSeek => {
                let plan = LaunchPlan::build(LaunchInput {
                    process_helper: helper,
                    workspace_root: root.into(),
                    sessions_root: root.join("sessions"),
                    selected_model_id: "creator-local:opaque-model".into(),
                    engine_base_url: scripted_model(root.into()),
                    engine_token: "fixture-token".into(),
                    permission_mode: Some("edit".into()),
                    parent_env: json!(support::environment()),
                    credential_custody: json!({}),
                    additional_directories: vec![],
                })
                .unwrap();
                let requests = vec![("initialize".into(), initialize), ("session/new".into(), session), ("session/prompt".into(), words)];
                actors::deepseek::spawn(resources, actors::deepseek::DeepseekRun { plan, run_id, requests, mcp: None }, 4)
            }
            Gemini => actors::gemini::spawn(
                resources,
                actors::gemini::GeminiRun {
                    helper,
                    args: vec![],
                    prompt,
                    run_id,
                    selected_model: "fixture-model".into(),
                    resume_session_id: None,
                    known_secrets: vec![],
                    environment_overlay: BTreeMap::new(),
                    mcp: None,
                    acp: None,
                    attachments: None,
                },
                4,
            ),
            Muse => {
                let run = actors::muse::MuseRun { project_full_access: false, helper, admitted: muse_admitted(root), prompt, run_id, request_timeout: LIMIT };                actors::muse::spawn(resources, run, 4)
            }
            OpenCode => {
                let run = actors::opencode::OpenCodeRun { reactions: None, helper, admitted: opencode_admitted(root), prompt, run_id, can_ask: true };
                actors::opencode::spawn(resources, run, 4)
            }
            Pi => {
                let run = actors::pi::PiRun { helper, admitted: pi_admitted(root), prompt, run_id, request_timeout: LIMIT, reactions: None };                actors::pi::spawn(resources, run, 4)
            }
            ZCode => actors::zcode::spawn(
                resources,
                actors::zcode::ZCodeRun {
                    helper,
                    admitted: zcode_admitted(root),
                    prompt,
                    run_id,
                    admission_timeout: actors::zcode::ADMISSION_TIMEOUT,
                    can_ask: true,
                    mcp: None,
                },
                4,
            ),
        };
        Self { agent, root: temp, access, sink, actor }
    }
    /// The agent is inside its turn: ten pieces written, or silent as asked.
    fn answering(self) -> Self {
        support::wait_until(|| self.has("answering"));
        self
    }
    fn has(&self, mark: &str) -> bool {
        self.root.path().join(mark).exists()
    }
    fn mark(&self, mark: &str) {
        std::fs::write(self.root.path().join(mark), "").unwrap();
    }
    /// Why the turn failed. ZCode has one code for all of these; its words say which.
    fn failure(&self) -> Option<String> {
        let failure = self.actor.completion.recv_timeout(LIMIT).unwrap().failure;
        if failure.as_deref() != Some("zcode_native_failed") {
            return failure;
        }
        let events = self.sink.0.lock().unwrap();
        let said = events.iter().find(|event| event["kind"] == "failure_message").expect("ZCode says why");
        said["message"].as_str().map(str::to_owned)
    }
    fn asked_the_person(&self) -> bool {
        let events = self.sink.0.lock().unwrap();
        events.iter().any(|event| match self.agent {
            Acp | AcpConnection => event["type"] == "permission_request",
            DeepSeek => event["kind"] == "permission",
            _ => event["kind"] == "native_request",
        })
    }
    /// Its access ends in the middle of the answer: the one end every agent reports alike.
    fn close(self) {
        self.access.withdrawn.store(true, Ordering::Release);
        assert_eq!(self.failure().as_deref(), Some("withdrawn_in_memory"), "{:?}", self.agent);
    }
}

#[test]
fn an_open_turn_does_not_read_the_disk_at_every_wake() {
    for agent in ALL {
        let (writes, silent): (&[&str], &[&str]) = (&[], &["silent"]);
        for marks in [writes, silent] {
            let fresh = once_in_three(|| {
                let turn = Turn::open(agent, marks).answering();
                // Past the last frames of the start, each of which has a check of its own.
                let started = turn.access.checks() + 10;
                support::wait_until(|| turn.access.checks() >= started);
                let (disk, checks, began) = (turn.access.disk.load(Ordering::Acquire), turn.access.checks(), Instant::now());
                support::wait_until(|| turn.access.checks() >= checks + 100);
                let (disk, took) = (turn.access.disk.load(Ordering::Acquire) - disk, began.elapsed());
                println!("{agent:?} {marks:?}: 100 wakes in {took:?}, {disk} of them read the disk");
                assert!(disk <= 2 + (took.as_millis() / 150) as usize, "{agent:?}: {disk} disk checks in {took:?}");
                let oldest = *turn.access.oldest.lock().unwrap();
                turn.close();
                oldest <= SEEN_WITHIN
            });
            assert!(fresh, "{agent:?}: a wake went by a disk check older than {SEEN_WITHIN:?}");
        }
    }
}

#[test]
fn a_change_on_disk_ends_an_open_turn_within_250_ms() {
    for agent in ALL {
        let within = once_in_three(|| {
            let turn = Turn::open(agent, &[]).answering();
            // Any moment between two disk checks may be the worst one: take the first.
            let resume = turn.access.hold_after(Check::Disk);
            let changed = Instant::now();
            turn.mark("withdrawn");
            resume.send(()).unwrap();
            assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"), "{agent:?}");
            let (kind, at) = turn.access.denied.lock().unwrap().expect("denied");
            println!("{agent:?}: seen after {:?}", at - changed);
            assert_eq!(kind, Check::Disk);
            at - changed <= SEEN_WITHIN
        });
        assert!(within, "{agent:?}: seen later than {SEEN_WITHIN:?}");
    }
}

#[test]
fn an_in_memory_withdrawal_ends_an_open_turn_at_the_next_wake() {
    for agent in ALL {
        // The run's own access, right after a full check: the next check refuses.
        let in_memory = once_in_three(|| {
            let turn = Turn::open(agent, &[]).answering();
            let resume = turn.access.hold_after(Check::Disk);
            turn.access.withdrawn.store(true, Ordering::Release);
            resume.send(()).unwrap();
            assert_eq!(turn.failure().as_deref(), Some("withdrawn_in_memory"), "{agent:?}");
            let (kind, _) = turn.access.denied.lock().unwrap().expect("denied");
            kind == Check::Memory
        });
        assert!(in_memory, "{agent:?}: left for the next disk check");

        // The account behind the model, in the middle of a wake that reads no disk.
        let turn = Turn::open(agent, &[]).answering();
        let resume = turn.access.hold_after(Check::Memory);
        turn.access.account_gone.store(true, Ordering::Release);
        resume.send(()).unwrap();
        assert_eq!(turn.failure().as_deref(), Some("account_gone"), "{agent:?}");
        let (kind, _) = turn.access.denied.lock().unwrap().expect("denied");
        assert_eq!(kind, Check::Memory, "{agent:?}: not left for the next disk check");
    }
}

#[test]
fn a_command_is_refused_when_the_disk_changed_since_the_last_wake() {
    for agent in TWO_WAY {
        let turn = Turn::open(agent, &["silent"]).answering();
        let resume = turn.access.hold_after(Check::Memory);
        turn.mark("withdrawn");
        let reply = turn
            .actor
            .handle
            .submit(ControlCommand::Steer {
                text: "one more thing".into(),
                expected_turn_id: "turn-1".into(),
                client_message_id: Some("intent".into()),
                attachments: vec![],
            })
            .unwrap();
        resume.send(()).unwrap();
        assert_eq!(reply.recv_timeout(LIMIT).unwrap(), ControlReply::Refused("actor_closed".into()), "{agent:?}");
        assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"), "{agent:?}");
        assert!(!turn.has("delivered"), "{agent:?}: nothing reached the agent");
    }
}

#[test]
fn a_question_of_the_agent_is_not_shown_when_the_disk_changed_since_the_last_wake() {
    for agent in TWO_WAY {
        // With its access in place the same question reaches the person.
        let turn = Turn::open(agent, &["silent"]).answering();
        turn.mark("ask");
        support::wait_until(|| turn.asked_the_person());
        turn.close();

        // Read in the wake that finds the change, or left behind by a word of the
        // answer for the closed agent's last output.
        let (alone, after_a_word): (&[&str], &[&str]) = (&["silent"], &["silent", "word-first"]);
        for marks in [alone, after_a_word] {
            let turn = Turn::open(agent, marks).answering();
            let resume = turn.access.hold_after(Check::Memory);
            turn.mark("withdrawn");
            turn.mark("ask");
            // The question waits for the actor.
            support::wait_until(|| turn.has("sent"));
            resume.send(()).unwrap();
            assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"), "{agent:?} {marks:?}");
            assert!(!turn.asked_the_person(), "{agent:?} {marks:?}");
            assert!(!turn.has("delivered"), "{agent:?} {marks:?}: nothing was answered");
        }
    }
}

#[test]
fn a_prompt_is_not_sent_when_the_disk_changed_during_the_start() {
    for agent in ANSWER_BEFORE_PROMPT {
        let turn = Turn::open(agent, &["withdraw-before-prompt"]);
        assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"), "{agent:?}");
        assert!(turn.has("withdrawn"), "{agent:?}: it answered the start");
        assert!(!turn.has("prompted"), "{agent:?}: the prompt was sent");
    }
}
