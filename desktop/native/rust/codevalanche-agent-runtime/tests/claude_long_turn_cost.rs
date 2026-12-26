//! A long Claude turn: what each new piece costs does not grow with the pieces
//! before it, and the journal still holds every record of the turn, in order.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, *},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    alloc::{GlobalAlloc, Layout, System},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

static COPIED: AtomicU64 = AtomicU64::new(0);
struct Counting;
// SAFETY: every call goes unchanged to the system allocator; only a sum is kept.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        COPIED.fetch_add(layout.size() as u64, Ordering::Relaxed);
        // SAFETY: the caller's own contract, passed on.
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        // SAFETY: the pointer came from `alloc` above, so from the system allocator.
        unsafe { System.dealloc(pointer, layout) }
    }
}
#[global_allocator]
static ALLOCATOR: Counting = Counting;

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
struct Journal(Mutex<Vec<Value>>);
impl ActorEventSink for Journal {
    fn retain_idle_process(&self) -> bool {
        true
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.0.lock().unwrap().push(event);
        Ok(())
    }
    fn result(&self, _: ActorResult) -> AgentResult<()> {
        Ok(())
    }
}
impl Journal {
    fn parked(&self) -> Option<Value> {
        self.0.lock().unwrap().iter().find(|event| event["kind"] == "actor_parked").cloned()
    }
}

const CLI: &str = r#"
const send=frame=>process.stdout.write(JSON.stringify(frame)+'\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line);
 if(frame.type!=='user')return;
 send({type:'system',subtype:'init',session_id:'fixture',model:'fixture-model'});
 for(let i=0;i<frame.pieces;i++){
  send({type:'assistant',session_id:'fixture',message:{id:'m'+i,role:'assistant',model:'fixture-model',content:[
   {type:'text',text:'piece '+i+'. '},{type:'tool_use',id:'t'+i,name:'Read',input:{file_path:'file-'+i}}]}});
  send({type:'user',session_id:'fixture',message:{role:'user',content:[{type:'tool_result',tool_use_id:'t'+i,content:'line '+i}]}});
 }
 send({type:'result',subtype:'success',session_id:'fixture',result:'done',is_error:false,num_turns:1});
});
"#;

/// One turn at a time: the allocator counts the whole process.
static ALONE: Mutex<()> = Mutex::new(());

/// The journal of one finished turn, and the bytes allocated while it ran.
fn turn(pieces: usize) -> (Arc<Journal>, u64) {
    let root = support::temporary();
    let script = root.path().join("cli.cjs");
    std::fs::write(&script, CLI).unwrap();
    let (runner, _captured, release) = support::runner();
    release.send(true).unwrap();
    let base = support::resources(root.path(), runner, Arc::new(support::Sink::default()));
    let journal = Arc::new(Journal::default());
    let before = COPIED.load(Ordering::Relaxed);
    let actor = actors::claude::spawn(
        ActorResources { model: Arc::new(Script(base.model.clone(), script)), sink: journal.clone(), ..base },
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true}),
            collector_options: json!({}),
            initial_input: json!({"type":"user","pieces":pieces,"message":{"role":"user","content":"test"}}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    support::wait_until(|| actor.handle.is_retained());
    let copied = COPIED.load(Ordering::Relaxed) - before;
    actor.handle.retire();
    let done = actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(done.failure, None);
    (journal, copied)
}

#[test]
fn a_turn_four_times_longer_costs_about_four_times_more() {
    let _alone = ALONE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let (_, short) = turn(100);
    let (_, long) = turn(400);
    println!("100 pieces: {short} bytes, 400 pieces: {long} bytes, {:.1} times more", long as f64 / short as f64);
    assert!(long < short * 6, "{long} bytes against {short}");
}

#[test]
fn the_journal_holds_every_record_of_the_turn_once_and_in_order() {
    let _alone = ALONE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let (journal, _) = turn(60);
    let parked = journal.parked().expect("the finished turn is announced");
    let records = parked["result"]["events"].as_array().unwrap();
    assert!(records.len() > 120, "{} records", records.len());
    let journal = journal.0.lock().unwrap();
    let written: Vec<_> = journal.iter().filter(|event| event["type"].is_string()).collect();
    let (of_the_turn, after) = written.split_at(records.len());
    assert_eq!(json!(of_the_turn).to_string(), json!(records).to_string());
    // Closing the CLI ends the last piece of the answer, once.
    assert!(after.len() <= 1 && after.iter().all(|event| event["content"]["done"] == true), "{after:?}");
    assert_eq!(parked["answerComplete"], true);
}
