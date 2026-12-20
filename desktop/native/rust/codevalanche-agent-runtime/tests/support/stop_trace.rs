//! Drive an existing synthetic CLI's real urgent channel through the run cancel route.
//! The fixture keeps its original process, output collector and completion receiver.
#![allow(dead_code)]
mod owner {
    include!("run_runtime.rs");
}
use codevalanche_agent_runtime::{
    actors::{ActorCompletion, ActorHandle, ActorResources, RunningActor},
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    runtime::{run_trace, ActorFactory, NativeActorPlan},
    workspace::BodyState,
    AgentResult, RealClock, RuntimeClock,
};
use serde_json::{json, Value};
use std::sync::{atomic::AtomicBool, mpsc, Arc, Mutex};
use std::time::Duration;

struct Existing {
    handle: ActorHandle,
    ready: mpsc::SyncSender<()>,
    gate: Mutex<Option<mpsc::Receiver<()>>>,
    done: Mutex<Option<mpsc::Receiver<ActorCompletion>>>,
}
impl ActorFactory for Existing {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        self.ready.send(()).unwrap();
        if let Some(gate) = self.gate.lock().unwrap().take() {
            gate.recv_timeout(Duration::from_secs(30)).expect("fixture did not release actor registration");
        }
        Ok(RunningActor {
            handle: self.handle.clone(),
            completion: self.done.lock().unwrap().take().unwrap(),
        })
    }
}
struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
}

pub const PRESS: &str = "req_a123456789ab";
/// Keep the test owner alive until the CLI witness has read its result.
/// Finishing the owner's worker early would race retirement of the cloned handle.
#[must_use]
pub struct Owner {
    replies: mpsc::Receiver<Value>,
    done: mpsc::Sender<ActorCompletion>,
    _root: tempfile::TempDir,
}
impl Owner {
    pub fn reply(&self, provider: &str, operation: &str, outcome: &str) {
        let row = self.replies.recv_timeout(Duration::from_secs(5))
            .unwrap_or_else(|_| panic!("{provider}: missing Stop reply diagnostic"));
        assert_eq!(row["traceId"], PRESS);
        assert_eq!(row["provider"], provider);
        assert_eq!(row["operation"], operation);
        assert_eq!(row["outcome"], outcome);
        assert_eq!(row.as_object().unwrap().len(), 7);
    }
}
impl Drop for Owner {
    fn drop(&mut self) {
        let _ = self.done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None });
    }
}
pub fn press(handle: &ActorHandle, provider: &str, operation: &str, outcome: &str) -> Owner {
    press_at(handle, provider, operation, outcome, false)
}
pub fn press_at(handle: &ActorHandle, provider: &str, operation: &str, outcome: &str, during_start: bool) -> Owner {
    let (ready, started) = mpsc::sync_channel(1);
    let (release, gate) = mpsc::channel();
    let (done, completion) = mpsc::channel();
    let actor = Existing { handle: handle.clone(), ready, gate: Mutex::new(during_start.then_some(gate)), done: Mutex::new(Some(completion)) };
    let (_root, runtime, ctx, id, _) = owner::execution_fixture(Arc::new(actor), false);
    let (tx, rx) = mpsc::channel();
    let (reply, replies) = mpsc::channel();
    let watched = id.clone();
    run_trace::install(Arc::new(move |line| {
        let row: Value = serde_json::from_str(line).unwrap();
        if row["runId"] == watched && row["step"].as_str().is_some_and(|s| s.starts_with("turn_stop.")) {
            if row["step"] == "turn_stop.reply" {
                let _ = reply.send(row);
            } else {
                let _ = tx.send(row);
            }
        }
    }));
    runtime.execute(&ctx, &id).unwrap();
    started.recv_timeout(Duration::from_secs(10)).unwrap();
    let service = RunsService::new(runtime.clone());
    let response = service.dispatch(&ctx, &AgentRequest {
        method: "POST".into(),
        path: format!("/api/codevalanche-desktop/agent/runs/{id}/cancel"),
        query: Default::default(), query_pairs: vec![], headers: Default::default(),
        body: BodyState::Json(json!({"id":PRESS,"reason":"user","pressedAt":RealClock.now()})),
        cancelled: Arc::new(AtomicBool::new(false)),
    }, &Lease).unwrap();
    let receipt: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(receipt["requestId"], PRESS);
    assert_eq!(receipt["stoppedRunId"], id);
    if during_start {
        assert!(!handle.stop_requested(), "the driver cannot yet see this actor");
        release.send(()).unwrap();
    }
    let mut signal = false;
    let mut delivery = false;
    while let Ok(row) = rx.recv_timeout(Duration::from_secs(3)) {
        assert_eq!(row["traceId"], PRESS);
        match row["step"].as_str() {
            Some("turn_stop.actor_signalled") => signal = true,
            Some("turn_stop.provider") => {
                assert_eq!(row, json!({"time":row["time"],"step":"turn_stop.provider",
                    "traceId":PRESS,"runId":id,"provider":provider,"operation":operation,"outcome":outcome}));
                delivery = true;
            }
            _ => {}
        }
        if signal && delivery { break; }
    }
    assert!(signal && delivery, "{provider}: signal={signal}, provider={delivery}");
    assert!(handle.stop_requested());
    Owner { done, replies, _root }
}
