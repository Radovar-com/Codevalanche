//! What a stopped Claude turn used: Claude Code says it in the turn's own
//! `result`, which comes after the Stop already ended the run.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, *},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

struct Script(Arc<dyn ModelReservation>, PathBuf);
impl ModelReservation for Script {
    fn facts(&self) -> &ModelFacts {
        self.0.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let mut material = self.0.launch_material(&[self.1.to_string_lossy().into_owned()])?;
        material.executable = std::env::var_os("FN3_TEST_NODE").expect("set FN3_TEST_NODE").into();
        Ok(material)
    }
}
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

/// Answers the interrupt first and ends the turn after it, as the real CLI.
const CLI: &str = r#"
const send=frame=>process.stdout.write(JSON.stringify(frame)+'\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line);
 if(frame.type==='user'){
  send({type:'system',subtype:'init',session_id:'fixture',model:'fixture-model'});
  send({type:'assistant',session_id:'fixture',message:{id:'m',role:'assistant',model:'fixture-model',content:[{type:'text',text:'started'}]}});
 }
 if(frame.type==='control_request'&&frame.request.subtype==='interrupt'){
  send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{}}});
  setTimeout(()=>send({type:'result',subtype:'error_during_execution',session_id:'fixture',is_error:true,num_turns:1,usage:{input_tokens:900,output_tokens:12,cache_read_input_tokens:100,cache_creation_input_tokens:0}}),300);
 }
});
"#;

/// Starts the CLI, stops its turn once it speaks, and waits for that many results.
fn stopped(cli: &str, results: usize) -> (tempfile::TempDir, RunningActor, Arc<Owner>) {
    let root = support::temporary();
    let script = root.path().join("cli.cjs");
    std::fs::write(&script, cli).unwrap();
    let (runner, _captured, release) = support::runner();
    release.send(true).unwrap();
    let base = support::resources(root.path(), runner, Arc::new(support::Sink::default()));
    let owner = Arc::new(Owner::default());
    let actor = actors::claude::spawn(
        ActorResources { model: Arc::new(Script(base.model.clone(), script)), sink: owner.clone(), ..base },
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true}),
            collector_options: json!({}),
            initial_input: json!({"type":"user","message":{"role":"user","content":"test"}}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    support::wait_until(|| owner.events.lock().unwrap().iter().any(|event| event.to_string().contains("started")));
    actor.handle.stop();
    support::wait_until(|| owner.results.lock().unwrap().len() >= results);
    (root, actor, owner)
}

#[test]
fn a_stopped_turn_s_tokens_reach_its_run_after_the_stop() {
    let (_root, actor, owner) = stopped(CLI, 2);
    {
        let results = owner.results.lock().unwrap();
        assert!(results[0].outcome == ActorOutcome::Stopped && results[0].usage.is_none(), "the Stop does not wait for the tokens");
        assert!(results[1].outcome == ActorOutcome::Observed && results[1].identity.is_none() && results[1].answer.is_empty());
        let usage = results[1].usage.as_ref().unwrap();
        assert_eq!((&usage["inputTokens"], &usage["outputTokens"], &usage["cacheReadInputTokens"]), (&json!(900.0), &json!(12.0), &json!(100.0)));
    }
    actor.handle.retire();
    actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
    // Closing the CLI tells the run's end again, with the same total.
    let results = owner.results.lock().unwrap();
    assert!(results[2..].iter().all(|again| again.usage.as_ref().is_some_and(|usage| usage["inputTokens"] == 900.0)));
}

/// N90: the same `result` again is the same turn; another one with equal numbers is not.
#[test]
fn a_late_result_sent_again_adds_its_tokens_once() {
    let twice = CLI
        .replace("setTimeout(()=>send({", "setTimeout(()=>['a','a','b'].forEach(uuid=>send({uuid,")
        .replace("cache_creation_input_tokens:0}}),300)", "cache_creation_input_tokens:0}})),300)");
    let (_root, actor, owner) = stopped(&twice, 4);
    let told: Vec<Value> = owner.results.lock().unwrap()[1..4].iter().map(|result| result.usage.as_ref().unwrap()["inputTokens"].clone()).collect();
    assert_eq!(told, [json!(900.0), json!(900.0), json!(1800.0)]);
    actor.handle.retire();
    actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
}
