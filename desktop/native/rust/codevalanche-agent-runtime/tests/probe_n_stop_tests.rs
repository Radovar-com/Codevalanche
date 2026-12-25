//! N10: a Stop sent to Claude is confirmed only when Claude says so.
//!
//! The runtime, its Stop, the Claude actor and the contained helper are the
//! product's own. The fake CLI reads the interrupt and, in one mode, goes on
//! writing its file until the test lets it end the turn. While it still works,
//! the journal must not say that the run was stopped: the takeover starts the
//! next author on that word, in the same folder.
#![allow(dead_code)]
#[path = "support/actors.rs"]
mod support;
#[path = "support/run_runtime.rs"]
mod fixture;

use codevalanche_agent_runtime::{
    actors::{self, ActorResources, RunningActor},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    runtime::{ActorFactory, NativeActorPlan, NativeRuntime},
    AgentContext, AgentResult,
};
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
    time::Duration,
};

/// `later`: the interrupt is read, but the turn works on until `finish` exists.
/// `at once`: the interrupt is answered and the turn ends, as asked.
const CLI: &str = r#"
const fs=require('node:fs'),path=require('node:path'),dir=process.argv[2],later=process.argv[3]==='later';
const send=frame=>process.stdout.write(JSON.stringify(frame)+'\n');
const file=name=>path.join(dir,name);
let steps=0;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line);
 if(frame.type==='user'){
  send({type:'system',subtype:'init',session_id:'11111111-1111-4111-8111-111111111111',model:'fixture-model'});
  send({type:'assistant',session_id:'11111111-1111-4111-8111-111111111111',message:{id:'m',role:'assistant',model:'fixture-model',content:[{type:'text',text:'started'}]}});
  fs.writeFileSync(file('started'),'');
 }
 if(frame.type==='control_request'&&frame.request.subtype==='interrupt'){
  fs.writeFileSync(file('interrupted'),'');
  const end=()=>{
   send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{}}});
   send({type:'result',subtype:'error_during_execution',session_id:'11111111-1111-4111-8111-111111111111',is_error:true,num_turns:1,usage:{input_tokens:1,output_tokens:1}});
  };
  if(!later)return end();
  const work=setInterval(()=>{
   if(fs.existsSync(file('finish'))){clearInterval(work);return end();}
   fs.writeFileSync(file('page.html'),'first author, step '+(++steps));
  },20);
 }
});
"#;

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
            args: vec![self.dir.join("cli.cjs").display().to_string(), self.dir.display().to_string(), self.mode.into()],
            cwd: self.dir.clone(),
            environment: support::environment(),
        })
    }
}

struct Turn {
    dir: PathBuf,
    mode: &'static str,
}
impl ActorFactory for Turn {
    fn start(&self, mut resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        resources.model = Arc::new(Script { facts: resources.model.facts().clone(), dir: self.dir.clone(), mode: self.mode });
        resources.authority = Arc::new(support::Authority(Arc::new(AtomicBool::new(true))));
        resources.runner = runner;
        Ok(actors::claude::spawn(
            resources,
            actors::claude::ClaudeRun {
                helper: support::helper(),
                launch_options: json!({"model":"fixture-model","streamInput":true}),
                collector_options: json!({}),
                initial_input: json!({"type":"user","message":{"role":"user","content":"Write the page."}}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            },
            4,
        ))
    }
}

fn confirmed(runtime: &NativeRuntime, ctx: &AgentContext, run: &str) -> bool {
    // The journal closes the turn for the owner at once; the takeover waits for the CLI's own word.
    runtime.stop_facts(ctx, run).unwrap().confirmed_seq.is_some() && !runtime.stop_unconfirmed(run)
}

/// Runs one turn, presses Stop and hands over when the CLI has read it.
fn stopped_turn(mode: &'static str, check: impl FnOnce(&Path, &NativeRuntime, &AgentContext, &str)) {
    let dir = support::temporary();
    std::fs::write(dir.path().join("cli.cjs"), CLI).unwrap();
    let (_temp, runtime, ctx, run, _) =
        fixture::execution_fixture(Arc::new(Turn { dir: dir.path().into(), mode }), false);
    runtime.execute(&ctx, &run).unwrap();
    support::wait_until(|| dir.path().join("started").exists());
    runtime.cancel(&ctx, &run, "user").unwrap();
    support::wait_until(|| dir.path().join("interrupted").exists());
    let facts = runtime.stop_facts(&ctx, &run).unwrap();
    assert!(facts.requested_seq.is_some(), "the Stop is recorded as asked for: {facts:?}");
    check(dir.path(), &runtime, &ctx, &run);
    runtime.revoke(&run).unwrap();
    support::wait_until(|| !runtime.execution_status(&ctx, &run).unwrap().retained);
}

#[test]
fn probe_n10_a_stop_claude_has_not_answered_is_not_confirmed() {
    stopped_turn("later", |dir, runtime, ctx, run| {
        let page = || std::fs::read_to_string(dir.join("page.html")).unwrap_or_default();
        support::wait_until(|| !page().is_empty());
        // Shorter than any limit after which the app may say "not confirmed".
        let early = support::within(Duration::from_millis(1_500), || confirmed(runtime, ctx, run)).then(page);
        if let Some(seen) = &early {
            support::wait_until(|| page() != *seen && !page().is_empty());
        }
        let status = runtime.state(ctx, run).unwrap().try_value().unwrap()["status"].clone();
        std::fs::write(dir.join("finish"), "").unwrap();
        assert!(
            early.is_none(),
            "the run counts as stopped (status {status}) while its Claude never answered the interrupt and still writes the file"
        );
        support::wait_until(|| confirmed(runtime, ctx, run));
    });
}

#[test]
fn probe_n10_control_a_stop_claude_answered_is_confirmed() {
    stopped_turn("at once", |_, runtime, ctx, run| {
        support::wait_until(|| confirmed(runtime, ctx, run));
        assert_eq!(runtime.state(ctx, run).unwrap().try_value().unwrap()["status"], "cancelled");
    });
}
