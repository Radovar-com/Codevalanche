include!("support/run_runtime.rs");

use std::sync::{atomic::Ordering, mpsc};
use std::time::{Duration, Instant};

struct Turn {
    sink: Arc<dyn ActorEventSink>,
    inbox: controls::ActorInbox,
    done: mpsc::Sender<ActorCompletion>,
}

struct ControlledActor(mpsc::Sender<Turn>);
impl ActorFactory for ControlledActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = controls::control_channel(4);
        let (done, completion) = mpsc::channel();
        inbox.set_retained(true);
        self.0.send(Turn { sink: resources.sink, inbox, done }).unwrap();
        Ok(RunningActor { handle, completion })
    }
}

struct Host(Arc<dyn NativeRunHost>, mpsc::Sender<(bool, bool)>);
impl NativeRunHost for Host {
    fn lock_admission(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.0.lock_admission(ctx, scope)
    }
    fn reserve(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        Ok(Arc::new(Checkpoint(self.0.reserve(ctx, request)?, self.1.clone())))
    }
    fn recover(&self, ctx: &AgentContext, scope: &RunScope, binding: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        self.0.recover(ctx, scope, binding)
    }
    fn retained_handoff(
        &self, ctx: &AgentContext, previous: &dyn RunReservation, next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn parked::RetainedHandoffAuthority>> {
        self.0.retained_handoff(ctx, previous, next)
    }
}

struct Checkpoint(Arc<dyn RunReservation>, mpsc::Sender<(bool, bool)>);
impl RunReservation for Checkpoint {
    fn binding(&self) -> Value { self.0.binding() }
    fn initial_policy(&self) -> AgentResult<Value> { self.0.initial_policy() }
    fn assert_current(&self) -> AgentResult<()> { self.0.assert_current() }
    fn request_stop(&self, answered: bool) -> AgentResult<()> { self.0.request_stop(answered) }
    fn revoke(&self) -> AgentResult<()> { self.0.revoke() }
    fn actor_authority(&self) -> Arc<dyn ActorAuthority> { self.0.actor_authority() }
    fn helper_runner(&self) -> Arc<dyn codevalanche_agent_process::HelperRunner> { self.0.helper_runner() }
    fn authorize_effect(&self, capability: &str, input: &Value) -> AgentResult<()> {
        self.0.authorize_effect(capability, input)
    }
    fn settle(&self, closed: bool, retained: bool) -> AgentResult<()> {
        if retained {
            self.1.send((closed, retained)).unwrap();
            return Err(AgentError::new(409, "limit_exceeded", "limit_exceeded"));
        }
        self.0.settle(closed, retained)?;
        self.1.send((closed, retained)).unwrap();
        Ok(())
    }
}

struct ObservedQueue(Arc<dyn RunQueue>, mpsc::Sender<String>);
impl RunQueue for ObservedQueue {
    fn assert_admissible(&self, ctx: &AgentContext, scope: &RunScope, start: &Value) -> AgentResult<()> {
        self.0.assert_admissible(ctx, scope, start)
    }
    fn pause(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<()> {
        self.0.pause(ctx, scope)
    }
    fn wake(&self, scope: &RunScope) {
        self.0.wake(scope);
        self.1.send(scope.conversation_id.clone()).unwrap();
    }
}

enum End {
    Answer,
    Stop,
    ParkBeforeStop,
}

fn check_next_message(end: End) {
    let stopped = !matches!(end, End::Answer);
    let parked_first = matches!(end, End::ParkBeforeStop);
    let (ready, turns) = mpsc::channel();
    let (report, settlements) = mpsc::channel();
    let (wake, wakes) = mpsc::channel();
    let (temp, mut runtime, ctx, id, log) = execution_fixture_with_host(
        Arc::new(ControlledActor(ready)), false, |host| Arc::new(Host(host, report)),
    );
    let services = &mut Arc::get_mut(&mut runtime).unwrap().services;
    services.queue = Arc::new(ObservedQueue(services.queue.clone(), wake));
    runtime.execute(&ctx, &id).unwrap();
    let timeout = Duration::from_secs(10);
    let turn = turns.recv_timeout(timeout).unwrap();
    let start = Instant::now();
    while !runtime.execution_status(&ctx, &id).unwrap().retained {
        assert!(start.elapsed() < timeout, "actor was not installed");
        std::thread::yield_now();
    }

    let next = AgentContext { request_id: "request_follow_up".into(), ..ctx.clone() };
    let prompt = json!({
        "action":"start_run", "serverRunId":"run_follow_up",
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),
            "conversationId":"conversation_fixture"},
        "goal":"Next message", "acceptedPrompt":"Next message"
    });
    let submit = || if stopped {
        runtime.admit_owner(&next, &prompt)
    } else {
        runtime.admit_owner_queued(&next, &prompt)
    };
    assert_eq!(submit().err().unwrap().code, "conversation_run_already_running");
    let answer = if stopped { "Partial answer" } else { "Complete answer" };
    if stopped && !parked_first {
        runtime.cancel(&ctx, &id, "user").unwrap();
        assert!(turn.inbox.stop_requested());
    } else if !stopped {
        turn.inbox.completed_answer.store(true, Ordering::Release);
    }
    turn.sink.result(ActorResult {
        identity: None, answer: answer.into(), usage: None, context: None,
        outcome: if stopped { ActorOutcome::Stopped } else { ActorOutcome::Completed },
    }).unwrap();
    assert!(wakes.try_iter().next().is_none());
    let parked = turn.sink.commit(json!({
        "kind":"actor_parked", "sessionId":"fixture-session", "taskCount":0,
        "answer":answer, "answerComplete":!stopped, "result":{"liveTasks":[]}
    }));
    let failure = if parked_first {
        parked.unwrap();
        assert!(runtime.execution_status(&ctx, &id).unwrap().running);
        assert!(settlements.try_recv().is_err());
        assert!(wakes.try_recv().is_err());
        runtime.cancel(&ctx, &id, "user").err().unwrap()
    } else {
        parked.unwrap_err()
    };
    assert_eq!(failure.code, "limit_exceeded");
    assert_eq!(settlements.try_recv().unwrap(), (false, true));
    let foreground = runtime.execution_status(&ctx, &id).unwrap();

    // Let the physical close succeed. A second failure would take a different cleanup path.
    drop(turn.inbox);
    turn.done.send(ActorCompletion {
        closure_confirmed: true, answered_at_stop: !stopped, failure: (!parked_first).then_some(failure.code),
    }).unwrap();
    assert_eq!(settlements.recv_timeout(timeout).unwrap(), (true, false));
    let start = Instant::now();
    while runtime.execution_status(&ctx, &id).unwrap().retained {
        assert!(start.elapsed() < timeout, "worker did not release its actor");
        std::thread::yield_now();
    }
    let status = wait_settled(&runtime, &ctx, &id);
    assert!(status.publication_error.is_none(), "{status:?}");
    let events = runtime.store.read_run(&id).unwrap();
    let terminal = if stopped { "run.cancelled" } else { "run.finished" };
    assert_eq!(events.last().unwrap()["kind"], terminal);
    let body = format!("body:assistant:{answer}");
    assert!(log.lock().unwrap().contains(&body));

    let admitted = submit().expect("the next message must be admitted in the same conversation");
    assert!(!admitted.replayed);
    assert_eq!(admitted.run_id, "run_follow_up");
    assert!(log.lock().unwrap().iter().any(|line| line == "body:user:Next message"));
    assert_eq!(log.lock().unwrap().iter().filter(|line| line.as_str() == "body:user:Next message").count(), 1);
    assert!(!foreground.running && foreground.retained);
    assert_eq!(wakes.try_iter().collect::<Vec<_>>(), ["conversation_fixture"]);
}

#[test]
fn a_queued_message_can_follow_an_answer_when_the_checkpoint_fails() {
    check_next_message(End::Answer);
}

#[test]
fn a_new_message_can_follow_stop_when_the_checkpoint_fails() {
    check_next_message(End::Stop);
}

#[test]
fn a_stop_recorded_after_parking_releases_the_conversation_on_checkpoint_failure() {
    check_next_message(End::ParkBeforeStop);
}
