//! Answers and questions the probes saw lost in the running app: what an agent
//! wrote before a close (N16), the answer of the next turn after a late or
//! doubled result (N20), the second of two questions asked together (N22).
//! The runtime, the Claude actor and the contained helper are the product's own.
#![allow(dead_code)]
#[path = "support/actors.rs"]
mod support;
#[path = "support/run_runtime.rs"]
mod fixture;

use codevalanche_agent_runtime::{
    actors::{self, *},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    runtime::{operations, startup_reconciliation::Options, ActorFactory, NativeActorPlan, NativeRuntime},
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc, Mutex},
    time::Duration,
};

const SESSION: &str = "11111111-1111-4111-8111-111111111111";

struct Script {
    facts: ModelFacts,
    dir: PathBuf,
    mode: &'static str,
}
impl ModelReservation for Script {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial {
            executable: std::env::var_os("FN3_TEST_NODE").expect("set FN3_TEST_NODE").into(),
            args: vec![self.dir.join("cli.cjs").display().to_string(), self.mode.into()],
            cwd: self.dir.clone(),
            environment: support::environment(),
        })
    }
}
fn claude(initial: &str) -> actors::claude::ClaudeRun {
    actors::claude::ClaudeRun {
        helper: support::helper(),
        launch_options: json!({"model":"fixture-model","streamInput":true}),
        collector_options: json!({}),
        initial_input: json!({"type":"user","message":{"role":"user","content":initial}}),
        accepts_effort: true,
        mcp: None,
        parked: None,
        plugin: None,
    }
}

// ------------------------------------------- N16, an agent's partial text

/// A run whose external agent wrote `PARTIAL ANSWER` and was cut by the
/// closing of the app. What the run keeps of it after the next start.
fn kept_after_a_restart() -> Value {
    let (_temp, rt, ctx, _, _) = fixture::execution_fixture(Arc::new(NativeActorsUnused), false);
    let at = "2026-10-28T13:00:01.000Z";
    let mut ctx = ctx;
    ctx.request_id = "request_cut".into();
    let run = "run_missions_cut";
    let tool = format!("missions_external_{run}");
    rt.admit(&ctx, &json!({"action":"start_run","serverRunId":run,"admissionKey":"missions:a1:first",
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}", ctx.projects.storage_root.display()),"conversationId":"conversation_cut"},
        "goal":"Write it.","acceptedPrompt":"Write it."})).unwrap();
    rt.request_tool(&ctx, run, &json!({"toolCallId":tool,"capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"Write it.","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
    let requested = rt.store.read_run(run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
    let ids = json!({"toolCallId":tool,"capabilityId":"external_agent.run","providerId":"external-agent"});
    let (owner, instance) = (requested["operation"]["ownerId"].as_str().unwrap(), requested["operation"]["runtimeInstanceId"].as_str().unwrap());
    operations::append_tool(&rt.store, run, "tool.started", &ids, at, owner, instance).unwrap();
    for part in ["PARTIAL ", "ANSWER"] {
        let mut chunk = ids.clone();
        chunk["chunk"] = json!(json!({"format":"codevalanche.assistant_delta.v1","text":part}).to_string());
        operations::append_tool(&rt.store, run, "tool.stdout", &chunk, at, owner, instance).unwrap();
    }
    rt.run_startup_reconciliation("interactive", &Options { now_ms: Some(1_793_192_700_000), ..Default::default() });
    let events = rt.store.read_run(run).unwrap();
    let cut = events.iter().find(|e| e["kind"] == "tool.failed").unwrap_or_else(|| panic!("control: the run must be settled as cut: {events:?}"));
    assert_eq!(cut["payload"]["error"]["code"], "external_agent_interrupted_by_runtime_restart", "control: cut by the restart");
    assert!(events.iter().any(|e| e["kind"] == "tool.stdout" && e["payload"]["chunk"].as_str().is_some_and(|c| c.contains("ANSWER"))), "control: the text was in the journal");
    cut["payload"]["output"]["assistantMessage"].clone()
}
struct NativeActorsUnused;
impl ActorFactory for NativeActorsUnused {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        panic!("control: nothing is started again in this test")
    }
}

#[test]
fn probe_n16_the_text_an_agent_wrote_before_a_close_is_kept_in_its_run() {
    assert_eq!(kept_after_a_restart(), "PARTIAL ANSWER", "N16: the run of a project's agent lost what it had written before the app closed");
}

// ------------------------------------------- N20, the answer of the next turn

/// `clean`: a stopped turn ends with one result. `late`: after it, text and a
/// second result of the same turn. `doubled`: a finished turn says its result
/// again a moment later. None of the late frames has an init before it.
const TURNS: &str = r#"
const mode=process.argv[2],session='11111111-1111-4111-8111-111111111111';
const send=frame=>process.stdout.write(JSON.stringify({session_id:session,...frame})+'\n');
const say=text=>send({type:'assistant',message:{id:'m_'+text.replace(/ /g,'_'),role:'assistant',model:'fixture-model',content:[{type:'text',text}]}});
const result=(text,input)=>send({type:'result',subtype:'success',is_error:false,num_turns:1,result:text,usage:{input_tokens:input,output_tokens:1}});
let turn=0;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line);
 if(frame.type==='user'){
  turn++;
  send({type:'system',subtype:'init',model:'fixture-model'});
  if(turn===2){say('NEW ANSWER');return result('NEW ANSWER',7);}
  say('FIRST PART');
  if(mode==='doubled'){result('FIRST PART',5);setTimeout(()=>result('FIRST PART',1111),300);}
 }
 if(frame.type==='control_request'&&frame.request.subtype==='interrupt'){
  send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{}}});
  send({type:'result',subtype:'error_during_execution',is_error:true,num_turns:1,usage:{input_tokens:1,output_tokens:1}});
  if(mode==='late'){say('OLD TEXT');result('OLD TEXT',1111);}
 }
});
"#;

#[derive(Default)]
struct Owner {
    events: Mutex<Vec<Value>>,
    results: Mutex<Vec<ActorResult>>,
}
impl ActorEventSink for Owner {
    fn retain_idle_process(&self) -> bool {
        true
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.events.lock().unwrap().push(event);
        Ok(())
    }
    fn result(&self, result: ActorResult) -> AgentResult<()> {
        self.results.lock().unwrap().push(result);
        Ok(())
    }
}
struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        struct Guard;
        Ok(Box::new(Guard))
    }
}

/// The answer and input tokens the second turn of the conversation ends with.
fn second_turn(mode: &'static str) -> (String, Value) {
    let dir = support::temporary();
    std::fs::write(dir.path().join("cli.cjs"), TURNS).unwrap();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let base = support::resources(dir.path(), runner, Arc::new(support::Sink::default()));
    let model = Arc::new(Script { facts: base.model.facts().clone(), dir: dir.path().into(), mode });
    let resources = |sink: Arc<Owner>| ActorResources { accepted_material: None, model: model.clone(), authority: base.authority.clone(), runner: base.runner.clone(), sink };
    let first = Arc::new(Owner::default());
    let actor = actors::claude::spawn(resources(first.clone()), claude("first"), 4);
    support::wait_until(|| first.events.lock().unwrap().iter().any(|e| e.to_string().contains("FIRST PART")));
    if mode != "doubled" {
        actor.handle.stop();
    }
    support::wait_until(|| !first.results.lock().unwrap().is_empty() && actor.handle.is_retained());
    if mode != "clean" {
        // The late frames come between the turns (at most 0.3 s after the end).
        // A fix may keep them or throw them away, so this only gives them time.
        support::within(Duration::from_secs(2), || first.events.lock().unwrap().iter().any(|e| e["kind"] == "retained_frame" && e["frame"]["type"] == "result" && e["frame"]["usage"]["input_tokens"] == 1111));
    }
    let second = Arc::new(Owner::default());
    let reply = actor.handle.submit(ControlCommand::ClaudeHandoff(Box::new(actors::claude::ClaudeHandoff {
        resources: resources(second.clone()),
        authority: Box::new(Transfer),
        initial_input: json!({"type":"user","message":{"role":"user","content":"second"}}),
        collector_options: json!({}),
        accepts_effort: true,
        mcp: None,
        parked: None,
    }))).unwrap().recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(reply, ControlReply::Accepted, "control: the same process takes the next message");
    support::wait_until(|| !second.results.lock().unwrap().is_empty());
    let (answer, tokens) = {
        let results = second.results.lock().unwrap();
        (results[0].answer.clone(), results[0].usage.as_ref().map_or(Value::Null, |u| u["inputTokens"].clone()))
    };
    actor.handle.retire();
    actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
    (answer, tokens)
}

#[test]
fn probe_n20_control_the_turn_after_a_clean_stop_has_its_own_answer() {
    assert_eq!(second_turn("clean"), ("NEW ANSWER".into(), json!(7.0)));
}

#[test]
fn probe_n20_what_a_stopped_turn_says_late_is_not_the_next_answer() {
    assert_eq!(second_turn("late"), ("NEW ANSWER".into(), json!(7.0)), "N20: the next turn ended with the stopped turn's late text");
}

#[test]
fn probe_n20_a_doubled_result_is_not_the_next_answer() {
    assert_eq!(second_turn("doubled"), ("NEW ANSWER".into(), json!(7.0)), "N20: the next turn ended with the repeated result of the one before");
}

// ------------------------------------------- N22, two questions together

/// Asks one or two questions in the same moment and ends with every answer.
const ASKS: &str = r#"
const names=process.argv[2]==='two'?['First?','Second?']:['First?'],session='11111111-1111-4111-8111-111111111111';
const send=frame=>process.stdout.write(JSON.stringify({session_id:session,...frame})+'\n');
const answers={};
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line);
 if(frame.type==='user'){
  send({type:'system',subtype:'init',model:'fixture-model'});
  names.forEach((question,i)=>send({type:'control_request',request_id:'ask-'+i,request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',tool_use_id:'toolu_'+i,
   input:{questions:[{question,header:'Pick',multiSelect:false,options:[{label:'Yes to '+question,description:'y'},{label:'No to '+question,description:'n'}]}]}}}));
 }
 if(frame.type==='control_response'){
  const given=frame.response.response?.updatedInput?.answers;
  if(!given)return;
  Object.assign(answers,given);
  if(Object.keys(answers).length===names.length){
   const text='GOT '+names.map(n=>answers[n]).join(' + ');
   send({type:'assistant',message:{id:'m',role:'assistant',model:'fixture-model',content:[{type:'text',text}]}});
   send({type:'result',subtype:'success',is_error:false,num_turns:1,result:text,usage:{input_tokens:1,output_tokens:1}});
  }
 }
});
"#;

struct Asking(PathBuf, &'static str);
impl ActorFactory for Asking {
    fn start(&self, mut resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        resources.model = Arc::new(Script { facts: resources.model.facts().clone(), dir: self.0.clone(), mode: self.1 });
        resources.authority = Arc::new(support::Authority(Arc::new(AtomicBool::new(true))));
        resources.runner = runner;
        Ok(actors::claude::spawn(resources, claude("Ask me."), 4))
    }
}

/// Answers every question the run shows with its first option, until it ends.
fn answered(mode: &'static str) -> (Vec<String>, String, String) {
    let dir = support::temporary();
    std::fs::write(dir.path().join("cli.cjs"), ASKS).unwrap();
    let (_temp, rt, ctx, run, _) = fixture::execution_fixture(Arc::new(Asking(dir.path().into(), mode)), false);
    rt.execute(&ctx, &run).unwrap();
    let state = |rt: &NativeRuntime, ctx: &AgentContext| rt.state(ctx, &run).unwrap().try_value().unwrap();
    let ended = |s: &Value| matches!(s["status"].as_str(), Some("finished" | "failed" | "cancelled" | "interrupted"));
    let mut asked: Vec<String> = vec![];
    loop {
        support::wait_until(|| { let s = state(&rt, &ctx); ended(&s) || s["pendingUserQuestion"]["status"] == "waiting" });
        let s = state(&rt, &ctx);
        if ended(&s) {
            break;
        }
        let pending = &s["pendingUserQuestion"];
        asked.push(pending["questions"][0]["prompt"].as_str().unwrap().to_owned());
        assert!(asked.len() <= 4, "a question came back: {asked:?}");
        // The second question of the pair has time to arrive.
        if support::within(Duration::from_millis(300), || ended(&state(&rt, &ctx))) {
            break;
        }
        rt.question(&ctx, &run, &json!({"requestId":pending["requestId"],"answers":{"question_1":{"selectedOptionIds":["option_1"],"freeText":""}}})).unwrap();
    }
    let end = state(&rt, &ctx)["status"].as_str().unwrap().to_owned();
    let events = rt.store.read_run(&run).unwrap();
    let last = events.iter().rev().find(|e| matches!(e["kind"].as_str(), Some("tool.resolved" | "tool.failed"))).cloned().unwrap_or(Value::Null);
    let _ = rt.revoke(&run);
    (asked, end, if last["kind"] == "tool.resolved" { last["payload"]["output"]["assistantMessage"].as_str().unwrap_or("").into() } else { last["payload"]["error"].to_string() })
}

#[test]
fn probe_n22_control_one_question_is_asked_answered_and_the_turn_ends() {
    assert_eq!(answered("one"), (vec!["First?".to_owned()], "finished".into(), "GOT Yes to First?".into()));
}

#[test]
fn probe_n22_two_questions_asked_together_are_both_asked_and_answered() {
    let (mut asked, end, said) = answered("two");
    asked.sort();
    assert!(
        asked == ["First?", "Second?"] && end == "finished" && said == "GOT Yes to First? + Yes to Second?",
        "N22: two questions of one agent at once: the owner was asked {asked:?}, the run ended {end}: {said}"
    );
}
