#[allow(dead_code)]
#[path = "support/run_runtime.rs"]
mod fixture;

use codevalanche_agent_runtime::{
    actors::{
        acp::AcpRun, controls::control_channel, ActorCompletion, ActorResources, ActorResult,
        RunningActor,
    },
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    ports::ModelReservation,
    runtime::{ActorFactory, ActorPlanOwner, NativeActorPlan, NativeToolRequest, RunScope},
    workspace::BodyState,
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::{
    sync::{atomic::AtomicBool, mpsc, Arc, Mutex},
    time::Duration,
};

const LIMIT: Duration = Duration::from_secs(10);
const PROMPT: &str = "Original model prompt";

struct PreparedPlan {
    ready: mpsc::Sender<Value>,
    release: Mutex<mpsc::Receiver<()>>,
}

impl ActorPlanOwner for PreparedPlan {
    fn prepare(
        &self,
        _: &AgentContext,
        scope: &RunScope,
        _: &dyn ModelReservation,
        input: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        let prompt = json!({"runId": input.run_id, "prompt": input.input["prompt"]});
        let plan = AcpRun {
            helper: scope.workspace_root.join("synthetic-agent"),
            args: vec![],
            initialize: json!({}),
            session: json!({}),
            prompt: prompt.clone(),
        };
        self.ready.send(prompt).unwrap();
        self.release.lock().unwrap().recv_timeout(LIMIT).unwrap();
        Ok(NativeActorPlan::Acp(plan))
    }

    fn observe_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        _: &ActorResult,
    ) -> AgentResult<()> {
        Ok(())
    }
}

#[derive(Default)]
struct Exchange {
    launches: Mutex<Vec<String>>,
    receipts: Mutex<Vec<Value>>,
}

struct RecordingActor(Arc<Exchange>);

impl ActorFactory for RecordingActor {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        let NativeActorPlan::Acp(plan) = plan else {
            panic!("expected prepared synthetic ACP plan");
        };
        let run = plan.prompt["runId"].as_str().unwrap().to_owned();
        self.0.launches.lock().unwrap().push(run);
        let exchange = self.0.clone();
        let (handle, _inbox) = control_channel(4);
        let (deliver, receive) = mpsc::channel();
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            let prompt: Value = receive.recv_timeout(LIMIT).unwrap();
            exchange.receipts.lock().unwrap().push(prompt);
            resources
                .sink
                .commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Synthetic reply"}}))
                .unwrap();
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
        });
        deliver.send(plan.prompt).unwrap();
        Ok(RunningActor { handle, completion })
    }
}

struct CurrentLease;

impl RequestLease for CurrentLease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

fn check_prepared_handoff(stop: bool) {
    let exchange = Arc::new(Exchange::default());
    let (_temp, mut runtime, ctx, run, _) =
        fixture::execution_fixture(Arc::new(RecordingActor(exchange.clone())), false);
    let (ready, prepared) = mpsc::channel();
    let (release, held) = mpsc::channel();
    Arc::get_mut(&mut runtime).unwrap().services.plans = Arc::new(PreparedPlan {
        ready,
        release: Mutex::new(held),
    });
    runtime.execute(&ctx, &run).unwrap();

    let prompt = prepared
        .recv_timeout(LIMIT)
        .expect("same run prepared its plan");
    assert_eq!(prompt, json!({"runId": run, "prompt": PROMPT}));
    assert!(runtime.execution_status(&ctx, &run).unwrap().running);
    assert!(exchange.launches.lock().unwrap().is_empty());
    assert!(exchange.receipts.lock().unwrap().is_empty());

    let stop_events = |events: Vec<Value>| {
        events
            .into_iter()
            .filter(|event| {
                matches!(
                    event["kind"].as_str(),
                    Some("run.cancel.requested" | "run.cancelled")
                )
            })
            .collect::<Vec<_>>()
    };
    if stop {
        let response = RunsService::new(runtime.clone())
            .dispatch(
                &ctx,
                &AgentRequest {
                    method: "POST".into(),
                    path: format!("/api/codevalanche-desktop/agent/runs/{run}/cancel"),
                    query: Default::default(),
                    query_pairs: vec![],
                    headers: Default::default(),
                    body: BodyState::Json(json!({"reason":"user"})),
                    cancelled: Arc::new(AtomicBool::new(false)),
                },
                &CurrentLease,
            )
            .expect("native Stop route");
        assert_eq!(response.status, 200);
        let receipt: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(receipt["ok"], true, "{receipt}");
        assert_eq!(receipt["runId"], run);
        assert_eq!(receipt["state"]["status"], "cancelled", "{receipt}");
        let events = stop_events(runtime.store.read_run(&run).unwrap());
        assert_eq!(events.len(), 2, "{events:?}");
        assert_eq!(events[0]["kind"], "run.cancel.requested");
        assert_eq!(events[1]["kind"], "run.cancelled");
        assert!(events[0]["seq"].as_u64().unwrap() < events[1]["seq"].as_u64().unwrap());
        assert!(
            runtime.execution_status(&ctx, &run).unwrap().running,
            "Stop must not stand in for worker exit"
        );
        assert!(exchange.launches.lock().unwrap().is_empty());
        assert!(exchange.receipts.lock().unwrap().is_empty());
    }

    release.send(()).unwrap();
    let settled = fixture::wait_settled(&runtime, &ctx, &run);
    let launches = exchange.launches.lock().unwrap();
    let receipts = exchange.receipts.lock().unwrap();
    println!(
        "case={} run={run} worker_settled={} launches={} receipts={}",
        if stop {
            "stop-during-barrier"
        } else {
            "control-without-stop"
        },
        !settled.running,
        launches.len(),
        receipts.len()
    );
    let state = runtime.state(&ctx, &run).unwrap().try_value().unwrap();
    assert!(!settled.running);
    assert!(!settled.retained);
    if stop {
        assert_eq!((launches.len(), receipts.len()), (0, 0));
        assert_eq!(state["status"], "cancelled", "{state}");
        assert_eq!(stop_events(runtime.store.read_run(&run).unwrap()).len(), 2);
    } else {
        assert_eq!(launches.as_slice(), [run.as_str()]);
        assert_eq!(receipts.as_slice(), [prompt]);
        assert_eq!(state["status"], "finished", "{state}");
        assert!(stop_events(runtime.store.read_run(&run).unwrap()).is_empty());
    }
}

#[test]
fn stop_during_prepared_plan_prevents_launch_and_receipt_after_release() {
    check_prepared_handoff(true);
}

#[test]
fn releasing_the_same_barrier_without_stop_launches_and_delivers_once() {
    check_prepared_handoff(false);
}
