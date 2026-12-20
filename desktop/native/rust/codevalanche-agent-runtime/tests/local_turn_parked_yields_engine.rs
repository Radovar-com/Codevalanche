// 6 Dec 2026 (1.1.79, Qwen4 35B on the local engine): the agent started a dev
// server in the background and answered. Its CLI stayed alive for the server
// ("parked"), and the run kept the local engine: the same conversation's next
// message waited "for its turn" behind it, and a turn on another model waited
// for its round, for as long as the dev server ran. A run parked on shell work
// only gives the engine back (place and round); one parked on a background
// subagent, which still asks the model, only gives up its place.
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    actors::{ActorCompletion, ActorOutcome, ActorResources, ActorResult, RunningActor},
    runtime::{ActorFactory, NativeActorPlan},
    AgentResult,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

static SERIAL: Mutex<()> = Mutex::new(());

/// Answers, then parks with `task` still running, until Stop.
struct AnswersAndParks(Value);
impl ActorFactory for AnswersAndParks {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let task = self.0.clone();
        std::thread::spawn(move || {
            inbox.set_retained(true);
            resources
                .sink
                .result(ActorResult { identity: None, answer: "Server is running.".into(), outcome: ActorOutcome::Completed, usage: None, context: None })
                .unwrap();
            resources.sink.commit(json!({"kind":"actor_parked","taskCount":1,"answer":"Server is running.","answerComplete":true,"result":{"liveTasks":[task]}})).unwrap();
            while !inbox.stop_requested() {
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

/// Runs a run that parks on `task`; answers (places given up, rounds given back).
fn park_on(task: Value) -> (usize, usize) {
    let yielded = runtime_fixture::YIELDED_LOCAL_TURNS.load(Ordering::SeqCst);
    let released = runtime_fixture::RELEASED_LOCAL_ENGINES.load(Ordering::SeqCst);
    let (_temp, runtime, ctx, id, _) = runtime_fixture::execution_fixture(Arc::new(AnswersAndParks(task)), false);
    runtime.execute(&ctx, &id).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let moved = |counter: &AtomicUsize, before: usize| counter.load(Ordering::SeqCst) - before;
    while moved(&runtime_fixture::YIELDED_LOCAL_TURNS, yielded) + moved(&runtime_fixture::RELEASED_LOCAL_ENGINES, released) == 0 {
        assert!(std::time::Instant::now() < deadline, "the parked run kept the local engine");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let answer = (moved(&runtime_fixture::YIELDED_LOCAL_TURNS, yielded), moved(&runtime_fixture::RELEASED_LOCAL_ENGINES, released));
    runtime.cancel(&ctx, &id, "user").ok();
    runtime.revoke(&id).ok();
    answer
}

#[test]
fn a_run_parked_on_a_dev_server_gives_the_local_engine_back() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let (yielded, released) = park_on(json!({"id":"vite","description":"npm run dev","taskType":"local_bash"}));
    assert!(released >= 1, "the round goes back, so another model can load");
    assert_eq!(yielded, 0);
}

#[test]
fn a_run_parked_on_a_background_subagent_releases_its_round_too() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let (yielded, released) = park_on(json!({"id":"agent-1","description":"review","taskType":"local_agent"}));
    assert!(released >= 1, "a parked background subagent must release its round so model switches never deadlock");
    assert_eq!(yielded, 0);
}

/// Emits a native AskUserQuestion request and waits for Stop.
struct AsksUserQuestion;
impl ActorFactory for AsksUserQuestion {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            resources
                .sink
                .commit(json!({
                    "kind": "native_request",
                    "id": "req-q1",
                    "method": "AskUserQuestion",
                    "params": {
                        "tool_name": "AskUserQuestion",
                        "tool_use_id": "tu-q1",
                        "input": {
                            "questions": [{
                                "question": "Proceed?",
                                "header": "Confirm",
                                "options": [
                                    {"label": "Yes", "description": "Continue"},
                                    {"label": "No", "description": "Stop"}
                                ],
                                "multiSelect": false
                            }]
                        }
                    }
                }))
                .unwrap();
            while !inbox.stop_requested() {
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn ask_user_question_yields_local_turn_while_waiting_for_user() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let before = runtime_fixture::YIELDED_LOCAL_TURNS.load(Ordering::SeqCst);
    let (_temp, runtime, ctx, id, _) = runtime_fixture::execution_fixture(Arc::new(AsksUserQuestion), false);
    runtime.execute(&ctx, &id).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while runtime_fixture::YIELDED_LOCAL_TURNS.load(Ordering::SeqCst) == before
        && std::time::Instant::now() < deadline
    {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let after = runtime_fixture::YIELDED_LOCAL_TURNS.load(Ordering::SeqCst);
    runtime.cancel(&ctx, &id, "user").ok();
    runtime.revoke(&id).ok();
    assert!(
        after > before,
        "AskUserQuestion must yield the local turn while waiting for the user"
    );
}
