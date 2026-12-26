//! interfata-2: what a turn's preparation took (the person's reactions, told to
//! that run) goes back when the turn is refused before any actor read it, and
//! stays taken once an actor ran the turn.
#[allow(dead_code)]
#[path = "support/run_runtime.rs"]
mod fixture;

use codevalanche_agent_runtime::{
    actors::{acp::AcpRun, controls::control_channel, ActorCompletion, ActorResources, ActorResult, RunningActor},
    ports::ModelReservation,
    runtime::{ActorFactory, ActorPlanOwner, NativeActorPlan, NativeToolRequest, RunScope},
    AgentContext, AgentError, AgentResult,
};
use serde_json::json;
use std::{
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Default)]
struct Plans {
    refuse: bool,
    prepared: Mutex<Vec<String>>,
    given_back: Mutex<Vec<String>>,
}

impl ActorPlanOwner for Plans {
    fn prepare(&self, _: &AgentContext, scope: &RunScope, _: &dyn ModelReservation, input: &NativeToolRequest) -> AgentResult<NativeActorPlan> {
        if self.refuse {
            return Err(AgentError::new(409, "native_plan_refused", "The plan was refused."));
        }
        Ok(NativeActorPlan::Acp(AcpRun {
            helper: scope.workspace_root.join("synthetic-agent"),
            args: vec![],
            initialize: json!({}),
            session: json!({}),
            prompt: json!({"runId": input.run_id}),
        }))
    }
    fn observe_result(&self, _: &AgentContext, _: &RunScope, _: &NativeToolRequest, _: &dyn ModelReservation, _: &ActorResult) -> AgentResult<()> {
        Ok(())
    }
    fn prepare_request(&self, _: &AgentContext, _: &RunScope, request: &mut NativeToolRequest) {
        self.prepared.lock().unwrap().push(request.run_id.clone());
    }
    fn give_back_request(&self, _: &AgentContext, _: &RunScope, run_id: &str) {
        self.given_back.lock().unwrap().push(run_id.into());
    }
}

struct Answering;
impl ActorFactory for Answering {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = control_channel(4);
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Done"}})).unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

fn run(refuse: bool) -> (String, Vec<String>, Vec<String>) {
    let (_temp, mut runtime, ctx, run, _) = fixture::execution_fixture(Arc::new(Answering), false);
    let plans = Arc::new(Plans { refuse, ..Plans::default() });
    Arc::get_mut(&mut runtime).unwrap().services.plans = plans.clone();
    let owners = Arc::strong_count(&runtime);
    runtime.execute(&ctx, &run).unwrap();
    let settled = fixture::wait_settled(&runtime, &ctx, &run);
    assert!(!settled.running);
    // The turn's worker holds the runtime until its last step, which is where
    // a refused turn gives back what it took.
    let deadline = Instant::now() + Duration::from_secs(10);
    while Arc::strong_count(&runtime) > owners {
        assert!(Instant::now() < deadline, "the turn's worker never ended");
        std::thread::yield_now();
    }
    let prepared = plans.prepared.lock().unwrap().clone();
    let given_back = plans.given_back.lock().unwrap().clone();
    (run, prepared, given_back)
}

#[test]
fn a_turn_refused_before_its_actor_gives_back_what_it_took() {
    let (id, prepared, given_back) = run(true);
    assert_eq!(prepared, [id.clone()]);
    assert_eq!(given_back, [id], "the refused turn kept the reactions it was told");
}

#[test]
fn a_turn_an_actor_ran_keeps_what_it_took() {
    let (id, prepared, given_back) = run(false);
    assert_eq!(prepared, [id]);
    assert!(given_back.is_empty(), "{given_back:?}");
}
