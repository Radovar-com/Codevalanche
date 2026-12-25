//! An agent may take its question back (Claude `control_cancel_request`, Codex
//! `serverRequest/resolved`): the card goes, an answer is never reported as
//! sent when nobody took it, and the agent can still ask its next question.
#![allow(dead_code)]
include!("support/run_runtime.rs");

use std::{sync::mpsc, time::Duration};

fn question(id: &str) -> Value {
    json!({"kind":"native_request","id":format!("req-{id}"),"method":"AskUserQuestion","params":{
        "tool_name":"AskUserQuestion","tool_use_id":id,"input":{"questions":[{
            "question":"Proceed?","header":"Confirm","multiSelect":false,
            "options":[{"label":"Yes","description":""},{"label":"No","description":""}]}]}}})
}

enum Step {
    Commit(Value),
    /// Refuses the next answer, as an actor whose request is gone does.
    Refuse,
    Accept,
}

struct Agent(
    Mutex<Option<mpsc::Receiver<Step>>>,
    mpsc::Sender<Result<(), String>>,
);
impl ActorFactory for Agent {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let steps = self.0.lock().unwrap().take().unwrap();
        let report = self.1.clone();
        let (handle, inbox) = controls::control_channel(4);
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.turn_input_written();
            for step in steps {
                let reply = match step {
                    Step::Commit(event) => {
                        report
                            .send(resources.sink.commit(event).map(|_| ()).map_err(|e| e.code))
                            .unwrap();
                        continue;
                    }
                    Step::Refuse => ControlReply::Refused("native_request_not_pending".into()),
                    Step::Accept => ControlReply::Accepted,
                };
                let envelope = inbox
                    .commands
                    .recv_timeout(Duration::from_secs(10))
                    .unwrap();
                assert!(matches!(envelope.command, ControlCommand::Respond { .. }));
                let _ = envelope.reply.send(reply);
            }
            let _ = done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            });
        });
        Ok(RunningActor { handle, completion })
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    run: String,
    steps: mpsc::Sender<Step>,
    committed: mpsc::Receiver<Result<(), String>>,
}
impl Fixture {
    fn new() -> Self {
        let (steps, inbox) = mpsc::channel();
        let (report, committed) = mpsc::channel();
        let (temp, runtime, ctx, run, _) =
            execution_fixture(Arc::new(Agent(Mutex::new(Some(inbox)), report)), false);
        runtime.execute(&ctx, &run).unwrap();
        Self {
            _temp: temp,
            runtime,
            ctx,
            run,
            steps,
            committed,
        }
    }
    fn agent(&self, event: Value) {
        self.steps.send(Step::Commit(event)).unwrap();
        self.committed
            .recv_timeout(Duration::from_secs(10))
            .unwrap()
            .unwrap();
    }
    fn pending(&self) -> Value {
        self.runtime
            .state(&self.ctx, &self.run)
            .unwrap()
            .try_value()
            .unwrap()["pendingUserQuestion"]
            .clone()
    }
    /// Every question still open, answered or not, the one on screen first.
    fn waiting(&self) -> Vec<String> {
        let state = self.runtime.state(&self.ctx, &self.run).unwrap();
        let state = state.try_value().unwrap();
        codevalanche_agent_runtime::kernel::open_questions(&state)
            .iter()
            .map(|q| q["requestId"].as_str().unwrap().to_owned())
            .collect()
    }
    fn settled(&self, id: &str) -> Vec<String> {
        let events = self.runtime.store.read_run(&self.run).unwrap();
        events
            .iter()
            .filter(|e| e["payload"]["requestId"] == id && e["kind"] != "user_question.requested")
            .map(|e| e["kind"].as_str().unwrap().to_owned())
            .collect()
    }
    fn answer(&self, id: &str) -> Result<(), String> {
        let question = self
            .runtime
            .store
            .read_run(&self.run)
            .unwrap()
            .iter()
            .find(|e| e["kind"] == "user_question.requested" && e["payload"]["requestId"] == id)
            .unwrap()["payload"]["questions"][0]
            .clone();
        let mut answers = json!({});
        answers[question["id"].as_str().unwrap()] =
            json!({"selectedOptionIds":[question["options"][0]["id"]]});
        self.runtime
            .api_action(
                &self.ctx,
                &self.run,
                &json!({"action":"answer_user_question","requestId":id,"answers":answers}),
            )
            .map(|_| ())
            .map_err(|e| e.code)
    }
}

#[test]
fn a_question_the_agent_took_back_stops_waiting_and_the_next_one_is_answered() {
    let f = Fixture::new();
    f.agent(question("q1"));
    assert_eq!(f.pending()["status"], "waiting");
    f.agent(json!({"kind":"native_request_withdrawn","id":"req-q1"}));
    assert_ne!(
        f.pending()["status"],
        "waiting",
        "nobody waits for this answer any more"
    );
    assert_eq!(
        f.answer("q1"),
        Err("ask_user_question_already_settled".into())
    );
    f.agent(question("q2"));
    assert_eq!(f.pending()["requestId"], "q2");
    f.steps.send(Step::Accept).unwrap();
    f.answer("q2").unwrap();
}

#[test]
fn an_answer_the_agent_refused_is_not_reported_as_sent() {
    let f = Fixture::new();
    f.agent(question("q1"));
    f.steps.send(Step::Refuse).unwrap();
    assert_eq!(
        f.answer("q1"),
        Err("ask_user_question_already_settled".into())
    );
    f.agent(question("q2"));
    assert_eq!(f.pending()["requestId"], "q2");
}

/// Two questions wait at once: only the one the agent took back is cancelled.
#[test]
fn taking_back_one_of_two_questions_leaves_the_other_answerable() {
    for (gone, left) in [("q1", "q2"), ("q2", "q1")] {
        let f = Fixture::new();
        f.agent(question("q1"));
        f.agent(question("q2"));
        f.agent(json!({"kind":"native_request_withdrawn","id":format!("req-{gone}")}));
        assert_eq!(f.waiting(), [left], "{gone} was taken back");
        f.answer(gone).unwrap_err();
        assert_eq!(
            f.waiting(),
            [left],
            "the refused answer went to no other question"
        );
        f.steps.send(Step::Accept).unwrap();
        f.answer(left).unwrap();
        assert_eq!(f.settled(gone), ["user_question.cancelled"]);
        assert_eq!(
            f.settled(left),
            ["user_question.answered", "user_question.resume_started"]
        );
        f.agent(question("q3"));
        assert_eq!(f.waiting(), ["q3"]);
    }
}

#[test]
fn a_refused_answer_to_one_of_two_questions_leaves_the_other_answerable() {
    for (refused, left) in [("q1", "q2"), ("q2", "q1")] {
        let f = Fixture::new();
        f.agent(question("q1"));
        f.agent(question("q2"));
        f.steps.send(Step::Refuse).unwrap();
        assert_eq!(
            f.answer(refused),
            Err("ask_user_question_already_settled".into())
        );
        assert_eq!(f.waiting(), [left]);
        f.steps.send(Step::Accept).unwrap();
        f.answer(left).unwrap();
        assert_eq!(
            f.settled(refused),
            ["user_question.answered", "user_question.cancelled"]
        );
        f.agent(question("q3"));
        assert_eq!(f.waiting(), ["q3"]);
    }
}

/// The answer waits because another automation works in the same folder, and meanwhile the
/// agent takes its question back: the answer goes to nobody, and the run is not started again.
#[test]
fn a_question_taken_back_while_its_answer_waits_is_cancelled() {
    use codevalanche_agent_runtime::runtime::answer_turn::{AnswerTurn, AnswerTurns};
    struct Waits(Arc<Mutex<Vec<Value>>>);
    impl AnswerTurns for Waits {
        fn arrives(&self, _: &str, _: &str, answer: &Value) -> AnswerTurn {
            self.0.lock().unwrap().push(answer.clone());
            AnswerTurn::Waits
        }
        fn done(&self, _: &str, _: &str, _: bool) {}
        fn keeps(&self, _: &str) -> bool {
            true
        }
    }
    let f = Fixture::new();
    let kept = Arc::new(Mutex::new(Vec::new()));
    f.runtime.set_answer_turns(Box::new(Waits(kept.clone())));
    f.agent(question("q1"));
    f.answer("q1").unwrap();
    f.agent(json!({"kind":"native_request_withdrawn","id":"req-q1"}));
    f.steps.send(Step::Refuse).unwrap();
    let answer = kept.lock().unwrap().pop().unwrap();
    let refused = f.runtime.deliver_answer(&f.ctx, &f.run, &answer).unwrap_err();
    assert_eq!(refused.code, "ask_user_question_already_settled");
    assert_eq!(f.settled("q1"), ["user_question.answered", "user_question.cancelled"]);
    f.agent(question("q2"));
    assert_eq!(f.waiting(), ["q2"]);
}
