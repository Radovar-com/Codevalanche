//! Claude Code may ask two `AskUserQuestion` at once: two `can_use_tool` requests before any
//! answer (seen on 2.1.45 to 2.1.357). Both reach the owner, one after the other, and each
//! answer goes back to its own request. The agent here is a simulated one.
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    actors::{ActorCompletion, ActorOutcome, ActorResources, ActorResult, ControlCommand, ControlReply, RunningActor},
    runtime::{ActorFactory, NativeActorPlan, NativeRuntime},
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

/// Asks both, reports every answer it gets and ends its turn after the second, or soon after Stop.
struct AsksTwice(Mutex<mpsc::Sender<(Value, Value)>>);
impl ActorFactory for AsksTwice {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = mpsc::channel();
        let report = self.0.lock().unwrap().clone();
        std::thread::spawn(move || {
            for (id, question) in [("req-1", "Which colour?"), ("req-2", "Which size?")] {
                let _ = resources.sink.commit(json!({"kind": "native_request", "id": id, "method": "can_use_tool", "params": {
                    "tool_name": "AskUserQuestion", "tool_use_id": format!("toolu-{id}"), "input": {"questions": [{
                        "question": question, "header": "Pick", "multiSelect": false,
                        "options": [{"label": "One", "description": "1"}, {"label": "Two", "description": "2"}]}]}}}));
            }
            let mut answered = 0;
            while answered < 2 {
                let Ok(envelope) = inbox.commands.recv_timeout(Duration::from_millis(300)) else {
                    if inbox.stop_requested() { break } else { continue }
                };
                let _ = envelope.reply.try_send(ControlReply::Accepted);
                if let ControlCommand::Respond { id, result, .. } = envelope.command {
                    let _ = report.send((id, result));
                    answered += 1;
                }
            }
            let _ = resources.sink.result(ActorResult { identity: None, answer: "Both answered.".into(), outcome: ActorOutcome::Completed, usage: None, context: None });
            let _ = done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None });
        });
        Ok(RunningActor { handle, completion })
    }
}

type Asked = (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String, mpsc::Receiver<(Value, Value)>);

fn state(rt: &NativeRuntime, ctx: &AgentContext, run: &str) -> Value {
    rt.state(ctx, run).unwrap().try_value().unwrap()
}
fn wait(what: &str, ready: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "{what}");
        std::thread::park_timeout(Duration::from_millis(5));
    }
}
fn asked() -> Asked {
    let (sender, answers) = mpsc::channel();
    let (temp, rt, ctx, run, _) = runtime_fixture::execution_fixture(Arc::new(AsksTwice(Mutex::new(sender))), false);
    rt.execute(&ctx, &run).unwrap();
    wait("both questions are on the run", || {
        rt.store.read_run(&run).unwrap().iter().filter(|e| e["kind"] == "user_question.requested").count() == 2
    });
    let now = state(&rt, &ctx, &run);
    assert_eq!((&now["status"], &now["pendingUserQuestion"]["requestId"]), (&json!("waiting_user_input"), &json!("toolu-req-1")), "the oldest is shown first");
    assert_eq!(now["queuedUserQuestions"][0]["requestId"], "toolu-req-2");
    (temp, rt, ctx, run, answers)
}
fn answer(rt: &Arc<NativeRuntime>, ctx: &AgentContext, run: &str, request: &str, option: usize) {
    let now = state(rt, ctx, run);
    let question = std::iter::once(&now["pendingUserQuestion"])
        .chain(now["queuedUserQuestions"].as_array().into_iter().flatten())
        .find(|q| q["requestId"] == request)
        .unwrap()["questions"][0]
        .clone();
    let answers = json!({question["id"].as_str().unwrap(): {"selectedOptionIds": [question["options"][option]["id"]]}});
    rt.question(ctx, run, &json!({"requestId": request, "answers": answers})).unwrap();
}

#[test]
fn each_answer_reaches_its_own_question_in_any_order_and_the_run_goes_on() {
    for order in [["req-1", "req-2"], ["req-2", "req-1"]] {
        let (_temp, rt, ctx, run, answers) = asked();
        for (at, request) in order.iter().enumerate() {
            answer(&rt, &ctx, &run, &format!("toolu-{request}"), at);
            let (id, result) = answers.recv_timeout(Duration::from_secs(10)).unwrap();
            assert_eq!(id, *request);
            let prompt = if *request == "req-1" { "Which colour?" } else { "Which size?" };
            assert_eq!(result["updatedInput"]["questions"][0]["question"], prompt);
            assert_eq!(result["updatedInput"]["answers"], json!({prompt: (if at == 0 { "One" } else { "Two" })}));
            if at == 0 {
                let now = state(&rt, &ctx, &run);
                assert_eq!((&now["status"], &now["pendingUserQuestion"]["status"]), (&json!("waiting_user_input"), &json!("waiting")), "the other still waits");
                assert_eq!(now["pendingUserQuestion"]["requestId"], format!("toolu-{}", order[1]));
                assert!(now.get("queuedUserQuestions").is_none());
            }
        }
        wait("the run ends well", || state(&rt, &ctx, &run)["status"] == "finished");
        assert_eq!(state(&rt, &ctx, &run)["pendingUserQuestion"], Value::Null);
    }
}

/// The Stop button, and the Stop another agent asks for through the journal's owner.
#[test]
fn stop_leaves_neither_question_waiting() {
    let (_temp, rt, ctx, run, _answers) = asked();
    rt.cancel(&ctx, &run, "user").unwrap();
    wait("the stopped run ends", || state(&rt, &ctx, &run)["status"] == "cancelled");
    let ended = state(&rt, &ctx, &run);
    assert!(ended["pendingUserQuestion"].is_null() && ended.get("queuedUserQuestions").is_none(), "{ended}");

    let (_temp, rt, ctx, run, answers) = asked();
    rt.api_action(&ctx, &run, &json!({"action": "request_cancel", "reason": "user"})).unwrap();
    let mut withdrawn = [(); 2].map(|_| answers.recv_timeout(Duration::from_secs(10)).unwrap());
    withdrawn.sort_by_key(|(id, _)| id.to_string());
    assert_eq!([&withdrawn[0].0, &withdrawn[1].0], ["req-1", "req-2"]);
    assert!(withdrawn.iter().all(|(_, result)| result["behavior"] == "deny"), "{withdrawn:?}");
    let cancelled: Vec<_> = rt.store.read_run(&run).unwrap().into_iter().filter(|e| e["kind"] == "user_question.cancelled").map(|e| e["payload"]["requestId"].clone()).collect();
    assert_eq!(cancelled, ["toolu-req-1", "toolu-req-2"]);
    wait("the stopped run ends", || state(&rt, &ctx, &run)["status"] == "cancelled");
}
