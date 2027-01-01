//! While an answer streams, the project, its deletions and the account are read
//! again from disk a few times a second, not for every piece of the answer. The
//! turn still ends within 250 ms of a change made on disk and at the next wake
//! after an in-memory one, and whatever is asked of the CLI, or by it, is
//! checked in full first. Run with the FN3 helper and Node of `retained_idle`.
#[path = "support/access.rs"]
mod access;
#[path = "support/actors.rs"]
mod support;
use access::{once_in_three, Access, Check, Script, ANSWER, LIMIT, SEEN_WITHIN};
use codevalanche_agent_runtime::{
    actors::{self, *},
    ports::ModelChoice,
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Instant,
};

/// The run's own record, and whether its prompt was written to the CLI.
struct Written(Arc<support::Sink>, AtomicBool);
impl ActorEventSink for Written {
    fn result(&self, result: ActorResult) -> AgentResult<()> {
        self.0.result(result)
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.0.commit(event)
    }
    fn turn_input_written(&self) {
        self.1.store(true, Ordering::Release);
    }
}

const CLAUDE: &str = r#"
let open=false;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line);
 if(frame.type==='control_request'){
  const reply=()=>send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{}}});
  if(frame.request.subtype!=='initialize'){fs.writeFileSync('delivered','');return reply();}
  if(fs.existsSync('withdraw-before-prompt'))fs.writeFileSync('withdrawn','');
  if(!open)return reply();
  fs.writeFileSync('hook-asked','');
  const waiting=setInterval(()=>{if(fs.existsSync('hook-ready')){clearInterval(waiting);reply();fs.writeFileSync('hook-answered','');}},5);
  return;
 }
 if(frame.type!=='user'){if(frame.type==='control_response')fs.writeFileSync('delivered','');return;}
 if(open){fs.writeFileSync('delivered','');return;}
 open=true;
 send({type:'system',subtype:'init',session_id,model:'fixture-model'});
 send({type:'stream_event',session_id,event:{type:'message_start',message:{id:'m',role:'assistant',model:'fixture-model',content:[]}}});
 send({type:'stream_event',session_id,event:{type:'content_block_start',index:0,content_block:{type:'text',text:''}}});
 answer(text=>({type:'stream_event',session_id,event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text}}}),
  ...['ask','ask-again'].map(request_id=>({type:'control_request',request_id,request:{subtype:'can_use_tool',tool_name:'Read',input:{}}})));
});
"#;
const CODEX: &str = r#"
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line);
 if(frame.id===undefined||!frame.method){if(frame.id!==undefined)fs.writeFileSync('delivered','');return;}
 if(frame.method==='turn/steer'){fs.writeFileSync('delivered','');}
 if(frame.method==='thread/start'&&fs.existsSync('withdraw-before-turn'))fs.writeFileSync('withdrawn','');
 if(frame.method==='turn/start')fs.writeFileSync('turn-started','');
 send({id:frame.id,result:{userAgent:'fixture',thread:{id:'fixture-thread'},turn:{id:'fixture-turn'},turnId:'fixture-turn'}});
 if(frame.method==='turn/start')answer(delta=>({method:'item/agentMessage/delta',params:{threadId:'fixture-thread',turnId:'fixture-turn',itemId:'answer',delta}}),
  ...['ask','ask-again'].map(id=>({id,method:'item/commandExecution/requestApproval',params:{threadId:'fixture-thread',turnId:'fixture-turn',itemId:'command',command:'fixture'}})));
});
"#;

#[derive(Clone, Copy, Debug)]
enum Cli {
    Claude,
    Codex,
}
struct Turn {
    root: tempfile::TempDir,
    access: Arc<Access>,
    sink: Arc<support::Sink>,
    written: Arc<Written>,
    choice: ModelChoice,
    actor: RunningActor,
}
impl Turn {
    fn open(cli: Cli, marks: &[&str]) -> Self {
        Self::open_with(cli, marks, json!({"model":"fixture-model","streamInput":true}))
    }
    fn open_with(cli: Cli, marks: &[&str], claude_options: Value) -> Self {
        let root = support::temporary();
        for mark in marks {
            std::fs::write(root.path().join(mark), "").unwrap();
        }
        let script = root.path().join("cli.cjs");
        let body = match cli {
            Cli::Claude => CLAUDE,
            Cli::Codex => CODEX,
        };
        std::fs::write(&script, format!("{ANSWER}{body}")).unwrap();
        let (runner, _captured, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let written = Arc::new(Written(sink.clone(), AtomicBool::new(false)));
        let access = Access::new(root.path());
        let base = support::resources(root.path(), runner, sink.clone());
        let choice = base.model.facts().choice.clone();
        let resources = ActorResources {
            authority: access.clone(),
            model: Arc::new(Script(base.model.clone(), script, access.clone())),
            sink: written.clone(),
            ..base
        };
        let actor = match cli {
            Cli::Claude => actors::claude::spawn(
                resources,
                actors::claude::ClaudeRun {
                    helper: support::helper(),
                    launch_options: claude_options,
                    collector_options: json!({}),
                    initial_input: json!({"type":"user","message":{"role":"user","content":"test"}}),
                    accepts_effort: true,
                    mcp: None,
                    parked: None,
                    plugin: None,
                },
                4,
            ),
            Cli::Codex => actors::codex::spawn(
                resources,
                actors::codex::CodexRun {
                    startup: Default::default(),
                    operation: actors::codex::CodexOperation::Turn,
                    helper: support::helper(),
                    args: vec![],
                    initialize: json!({}),
                    thread: actors::codex::ThreadAction::Start(json!({})),
                    turn: json!({"input":[]}),
                    known_secrets: vec![],
                    base_time_ms: 0,
                    image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)),
                    plugin: None,
                },
                4,
            ),
        };
        Self { root, access, sink, written, choice, actor }
    }
    /// The CLI is inside its turn: ten pieces written, or silent as asked.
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
    fn failure(&self) -> Option<String> {
        self.actor.completion.recv_timeout(LIMIT).unwrap().failure
    }
    /// What the CLI wrote is in the relay, and what it was sent has reached it.
    fn sent(&self) {
        support::wait_until(|| self.has("sent"));
    }
    fn asked_the_person(&self) -> bool {
        let events = self.sink.0.lock().unwrap();
        events.iter().any(|event: &Value| event["kind"] == "native_request" || event["kind"] == "server_request")
    }
}

/// Nor does an open turn that says nothing: its actor still wakes every 10 ms.
#[test]
fn a_streamed_answer_does_not_read_the_disk_for_every_piece() {
    let (writes, silent): (&[&str], &[&str]) = (&[], &["silent"]);
    for (cli, marks) in [(Cli::Claude, writes), (Cli::Codex, writes), (Cli::Claude, silent), (Cli::Codex, silent)] {
        let turn = Turn::open(cli, marks).answering();
        let (disk, checks, began) = (turn.access.disk.load(Ordering::Acquire), turn.access.checks(), Instant::now());
        support::wait_until(|| turn.access.checks() >= checks + 100);
        let (disk, took) = (turn.access.disk.load(Ordering::Acquire) - disk, began.elapsed());
        turn.access.withdrawn.store(true, Ordering::Release);
        assert_eq!(turn.failure().as_deref(), Some("withdrawn_in_memory"), "{cli:?}");
        println!("{cli:?} {marks:?}: 100 wakes in {took:?}, {disk} of them read the disk");
        assert!(disk <= 2 + (took.as_millis() / 150) as usize, "{cli:?}: {disk} disk checks in {took:?}");
        let oldest = *turn.access.oldest.lock().unwrap();
        assert!(oldest <= SEEN_WITHIN, "{cli:?}: a wake went by a disk check {oldest:?} old");
    }
}

#[test]
fn a_change_on_disk_ends_a_streaming_turn_within_250_ms() {
    for cli in [Cli::Claude, Cli::Codex] {
        let within = once_in_three(|| {
            let turn = Turn::open(cli, &[]).answering();
            // Any moment between two disk checks may be the worst one: take the first.
            let resume = turn.access.hold_after(Check::Disk);
            let changed = Instant::now();
            turn.mark("withdrawn");
            resume.send(()).unwrap();
            assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"), "{cli:?}");
            let (kind, at) = turn.access.denied.lock().unwrap().expect("denied");
            println!("{cli:?}: seen after {:?}", at - changed);
            assert_eq!(kind, Check::Disk);
            at - changed <= SEEN_WITHIN
        });
        assert!(within, "{cli:?}: seen later than {SEEN_WITHIN:?}");
    }
}

#[test]
fn an_in_memory_withdrawal_ends_a_streaming_turn_at_the_next_wake() {
    for cli in [Cli::Claude, Cli::Codex] {
        // The run's own access, right after a full check: the next check refuses.
        let in_memory = once_in_three(|| {
            let turn = Turn::open(cli, &[]).answering();
            let resume = turn.access.hold_after(Check::Disk);
            let before = turn.access.checks();
            turn.access.withdrawn.store(true, Ordering::Release);
            resume.send(()).unwrap();
            assert_eq!(turn.failure().as_deref(), Some("withdrawn_in_memory"), "{cli:?}");
            assert_eq!(turn.access.checks(), before + 1, "{cli:?}: the very next check refuses");
            let (kind, _) = turn.access.denied.lock().unwrap().expect("denied");
            kind == Check::Memory
        });
        assert!(in_memory, "{cli:?}: left for the next disk check");

        // The account behind the model, in the middle of a wake that reads no disk.
        let turn = Turn::open(cli, &[]).answering();
        let resume = turn.access.hold_after(Check::Memory);
        let before = turn.access.checks();
        turn.access.account_gone.store(true, Ordering::Release);
        resume.send(()).unwrap();
        assert_eq!(turn.failure().as_deref(), Some("account_gone"), "{cli:?}");
        assert_eq!(turn.access.checks(), before, "{cli:?}: this same wake refuses");
        let (kind, _) = turn.access.denied.lock().unwrap().expect("denied");
        assert_eq!(kind, Check::Memory, "{cli:?}: not left for the next disk check");
    }
}

#[test]
fn a_command_is_refused_when_the_disk_changed_since_the_last_wake() {
    for cli in [Cli::Claude, Cli::Codex] {
        let turn = Turn::open(cli, &["silent"]).answering();
        let resume = turn.access.hold_after(Check::Memory);
        turn.mark("withdrawn");
        let reply = turn
            .actor
            .handle
            .submit(ControlCommand::Steer {
                text: "one more thing".into(),
                expected_turn_id: "fixture-turn".into(),
                client_message_id: Some("intent".into()),
                attachments: vec![],
            })
            .unwrap();
        resume.send(()).unwrap();
        // Each CLI's own answer for a turn that just ended: Codex hands the message back.
        let refused = match cli {
            Cli::Claude => ControlReply::Refused("actor_closed".into()),
            Cli::Codex => ControlReply::NextTurn,
        };
        assert_eq!(reply.recv_timeout(LIMIT).unwrap(), refused, "{cli:?}");
        assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"), "{cli:?}");
        assert!(!turn.has("delivered"), "{cli:?}: nothing reached the CLI");
    }
}

#[test]
fn a_request_of_the_cli_is_not_shown_when_the_disk_changed_since_the_last_wake() {
    for cli in [Cli::Claude, Cli::Codex] {
        let turn = Turn::open(cli, &["silent"]).answering();
        let resume = turn.access.hold_after(Check::Memory);
        turn.mark("withdrawn");
        turn.mark("ask");
        turn.sent();
        resume.send(()).unwrap();
        assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"), "{cli:?}");
        assert!(!turn.asked_the_person(), "{cli:?}");
        assert!(!turn.has("delivered"), "{cli:?}: nothing was answered");
    }
}

#[test]
fn a_codex_turn_does_not_start_when_the_disk_changed_since_the_last_wake() {
    let turn = Turn::open(Cli::Codex, &["withdraw-before-turn"]);
    assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"));
    assert!(!turn.has("turn-started"));
}

#[test]
fn a_claude_prompt_is_not_written_when_the_disk_changed_during_the_start() {
    let full = json!({"model":"fixture-model","streamInput":true,"permissionMode":"bypassPermissions"});
    let turn = Turn::open_with(Cli::Claude, &["withdraw-before-prompt"], full);
    assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"));
    assert!(turn.has("withdrawn"), "the CLI answered the start");
    assert!(!turn.written.1.load(Ordering::Acquire), "the prompt was written");
}

/// While a shell command runs, Claude is asked for its output so far. That is
/// asked under access checked right then, like everything else sent to the CLI.
#[test]
fn a_running_command_is_read_only_after_a_check_on_disk() {
    let turn = Turn::open(Cli::Claude, &["silent"]).answering();
    let resume = turn.access.hold_after(Check::Memory);
    turn.mark("command");
    turn.sent();
    // The next wake is late enough for its own disk check; the command's frames
    // came in this one, so the read is due right after that check.
    let own = turn.access.gate(Check::Disk);
    resume.send(()).unwrap();
    let resume = own.reached();
    let again = turn.access.gate(Check::Disk);
    resume.send(()).unwrap();
    let resume = again.reached();
    turn.mark("settle");
    support::wait_until(|| turn.has("settled"));
    assert!(!turn.has("delivered"), "the CLI was asked before the check");
    resume.send(()).unwrap();
    support::wait_until(|| turn.has("delivered"));
    turn.actor.handle.retire();
    assert_eq!(turn.failure(), None);
}

/// Once Codex is closed nobody can answer it, so what it still wrote is kept
/// but its questions are not put to the person.
#[test]
fn a_question_read_after_codex_was_closed_is_not_shown() {
    let turn = Turn::open(Cli::Codex, &["silent"]).answering();
    let resume = turn.access.hold_after(Check::Memory);
    turn.mark("ask");
    turn.sent();
    turn.actor.handle.retire();
    resume.send(()).unwrap();
    assert_eq!(turn.failure(), None);
    let events = turn.sink.0.lock().unwrap();
    assert!(!events.iter().any(|event| event["kind"] == "server_request" && event["id"] == "ask-again"));
}

#[test]
fn full_access_that_waits_for_its_hook_is_not_given_on_an_old_check() {
    let turn = Turn::open(Cli::Claude, &["silent"]).answering();
    let picked_choice = turn.choice.clone();
    let _reply = turn.actor.handle.submit(ControlCommand::Permission { picked_choice, mode: "bypassPermissions".into() }).unwrap();
    support::wait_until(|| turn.has("hook-asked"));
    // From here to the hook's answer every wake reads the disk.
    let (disk, memory) = (turn.access.disk.load(Ordering::Acquire), turn.access.memory.load(Ordering::Acquire));
    support::wait_until(|| turn.access.disk.load(Ordering::Acquire) >= disk + 20);
    assert_eq!(turn.access.memory.load(Ordering::Acquire), memory);
    let resume = turn.access.hold_after(Check::Disk);
    turn.mark("withdrawn");
    turn.mark("hook-ready");
    support::wait_until(|| turn.has("hook-answered"));
    resume.send(()).unwrap();
    assert_eq!(turn.failure().as_deref(), Some("withdrawn_on_disk"));
    assert!(!turn.has("delivered"), "the CLI was never told to stop asking");
}
