//! An answer to the agent's question is confirmed only where an agent gets it. The agent here is
//! a simulated one.
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    actors::{controls::control_channel, ActorCompletion, ActorOutcome, ActorResources, ActorResult, ControlCommand, ControlReply, RunningActor},
    runtime::{ActorFactory, NativeActorPlan, NativeRuntime},
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

fn completed(resources: &ActorResources, answer: &str) -> ActorCompletion {
    let _ = resources.sink.result(ActorResult { identity: None, answer: answer.into(), outcome: ActorOutcome::Completed, usage: None, context: None });
    ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }
}
fn state(rt: &NativeRuntime, ctx: &AgentContext, run: &str) -> Value {
    rt.state(ctx, run).unwrap().try_value().unwrap()
}
fn wait(what: &str, ready: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "{what}");
        std::thread::yield_now();
    }
}
fn answer_to(state: &Value) -> Value {
    let pending = &state["pendingUserQuestion"];
    let question = &pending["questions"][0];
    json!({"requestId": pending["requestId"], "answers": {question["id"].as_str().unwrap(): {"selectedOptionIds": [question["options"][0]["id"]]}}})
}
fn kinds(rt: &NativeRuntime, run: &str, kind: &str) -> usize {
    rt.store.read_run(run).unwrap().iter().filter(|e| e["kind"] == kind).count()
}

/// The agent takes its own question back and works on, until told to end.
struct TakesItBack(Mutex<Option<mpsc::Receiver<()>>>);
impl ActorFactory for TakesItBack {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = control_channel(4);
        let (done, completion) = mpsc::channel();
        let gate = self.0.lock().unwrap().take().unwrap();
        std::thread::spawn(move || {
            for (id, question) in [("req-1", "Which colour?"), ("req-2", "Which size?")] {
                let _ = resources.sink.commit(json!({"kind": "native_request", "id": id, "method": "can_use_tool", "params": {
                    "tool_name": "AskUserQuestion", "tool_use_id": format!("toolu-{id}"), "input": {"questions": [{
                        "question": question, "header": "Pick", "multiSelect": false,
                        "options": [{"label": "One", "description": "1"}, {"label": "Two", "description": "2"}]}]}}}));
            }
            let _ = gate.recv();
            let _ = resources.sink.commit(json!({"kind": "native_request_withdrawn", "id": "req-1"}));
            while let Ok(envelope) = inbox.commands.recv_timeout(Duration::from_secs(20)) {
                let known = matches!(&envelope.command, ControlCommand::Respond { id, .. } if id == "req-2");
                let _ = envelope.reply.try_send(if known { ControlReply::Accepted } else { ControlReply::Refused("native_request_not_pending".into()) });
                if known {
                    break;
                }
            }
            let end = completed(&resources, "Done.");
            let _ = done.send(end);
        });
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn a_question_the_agent_took_back_leaves_the_screen_and_its_answer_is_not_confirmed() {
    let (take_back, gate) = mpsc::channel();
    let (_temp, rt, ctx, run, _) = runtime_fixture::execution_fixture(Arc::new(TakesItBack(Mutex::new(Some(gate)))), false);
    rt.execute(&ctx, &run).unwrap();
    wait("both questions are up", || kinds(&rt, &run, "user_question.requested") == 2);
    let late = answer_to(&state(&rt, &ctx, &run));
    assert_eq!(late["requestId"], "toolu-req-1");
    take_back.send(()).unwrap();
    wait("the question taken back leaves the screen", || state(&rt, &ctx, &run)["pendingUserQuestion"]["requestId"] == "toolu-req-2");
    assert!(rt.question(&ctx, &run, &late).is_err(), "nobody hears this answer");
    assert_eq!(kinds(&rt, &run, "user_question.answered"), 0);
    // The other question is still the agent's, and its answer arrives.
    let other = answer_to(&state(&rt, &ctx, &run));
    rt.question(&ctx, &run, &other).unwrap();
    wait("the turn ends well", || state(&rt, &ctx, &run)["status"] == "finished");
}

/// The agent reads the answer, never says so, and later dies.
struct NeverReplies(Mutex<Option<mpsc::Receiver<()>>>);
impl ActorFactory for NeverReplies {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = control_channel(4);
        let (done, completion) = mpsc::channel();
        let gate = self.0.lock().unwrap().take().unwrap();
        std::thread::spawn(move || {
            let _ = resources.sink.commit(json!({"kind": "native_request", "id": "req-1", "method": "can_use_tool", "params": {
                "tool_name": "AskUserQuestion", "tool_use_id": "toolu-req-1", "input": {"questions": [{
                    "question": "Which colour?", "header": "Pick", "multiSelect": false,
                    "options": [{"label": "One", "description": "1"}, {"label": "Two", "description": "2"}]}]}}}));
            let _held = inbox.commands.recv();
            let _ = gate.recv();
            let _ = done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: Some("claude_cli_external_agent_failed".into()) });
        });
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn an_answer_the_agent_may_have_read_is_neither_confirmed_nor_offered_again() {
    let (die, gate) = mpsc::channel();
    let (_temp, rt, ctx, run, _) = runtime_fixture::execution_fixture(Arc::new(NeverReplies(Mutex::new(Some(gate)))), false);
    rt.execute(&ctx, &run).unwrap();
    wait("the question is up", || state(&rt, &ctx, &run)["pendingUserQuestion"]["status"] == "waiting");
    let answer = answer_to(&state(&rt, &ctx, &run));
    assert_eq!(rt.question(&ctx, &run, &answer).err().map(|e| e.code).as_deref(), Some("native_approval_not_delivered"));
    assert_eq!(rt.question(&ctx, &run, &answer).err().map(|e| e.code).as_deref(), Some("ask_user_question_already_settled"));
    die.send(()).unwrap();
    // Its own failure, not an interruption that would send the answer a second time.
    wait("the turn ends as itself", || state(&rt, &ctx, &run)["status"] == "failed");
}

/// The agent closes with the answer still waiting in its queue.
struct ClosesFirst;
impl ActorFactory for ClosesFirst {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = control_channel(4);
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = resources.sink.commit(json!({"kind": "native_request", "id": "req-1", "method": "can_use_tool", "params": {
                "tool_name": "AskUserQuestion", "tool_use_id": "toolu-req-1", "input": {"questions": [{
                    "question": "Which colour?", "header": "Pick", "multiSelect": false,
                    "options": [{"label": "One", "description": "1"}, {"label": "Two", "description": "2"}]}]}}}));
            // What `ActorInbox::refuse_pending` answers to everything still queued.
            if let Ok(unread) = inbox.commands.recv_timeout(Duration::from_secs(20)) {
                let _ = unread.reply.try_send(ControlReply::Refused("actor_closed".into()));
            }
            let _ = done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: Some("claude_cli_external_agent_failed".into()) });
        });
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn an_answer_still_queued_when_the_agent_closed_is_kept_for_a_new_turn() {
    let (_temp, rt, ctx, run, _) = runtime_fixture::execution_fixture(Arc::new(ClosesFirst), false);
    rt.execute(&ctx, &run).unwrap();
    wait("the question is up", || state(&rt, &ctx, &run)["pendingUserQuestion"]["status"] == "waiting");
    let answer = answer_to(&state(&rt, &ctx, &run));
    assert_eq!(rt.question(&ctx, &run, &answer).err().map(|e| e.code).as_deref(), Some("native_approval_not_delivered"));
    wait("the turn is an interruption", || state(&rt, &ctx, &run)["status"] == "interrupted");
    assert_eq!(kinds(&rt, &run, "user_question.cancelled"), 0, "the answer is still there to be carried");
}
