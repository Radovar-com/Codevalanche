//! n10 I2 (Maintainer's native rule and decision A2, 15 Nov 2026): a token budget
//! only announces. When the run's or the workspace's token budget is used
//! up, the runtime keeps the `budget.updated` event (the announcement) and
//! still dispatches the agent's turn: no `run_budget_exhausted` or
//! `workspace_budget_exhausted` refusal of `external_agent.run` or
//! `model.invoke` (RV3-A2 N3).
include!("support/run_runtime.rs");

use std::sync::atomic::{AtomicBool, Ordering};

struct Recording { started: Arc<AtomicBool> }
impl ActorFactory for Recording {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        self.started.store(true, Ordering::SeqCst);
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        done.send(ActorCompletion { closure_confirmed: false, answered_at_stop: false, failure: None }).unwrap();
        Ok(RunningActor { handle, completion })
    }
}

fn used_up(budget_id: &str) {
    let started = Arc::new(AtomicBool::new(false));
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(Recording { started: started.clone() }), false);
    rt.store
        .append(&run, "budget.updated", &json!({"budgetId": budget_id, "metric": "tokens", "severity": "blocked",
            "current": 1_000_000, "limit": 1_000_000, "message": "Token budget reached."}), "2026-10-28T13:00:01.000Z")
        .unwrap();
    let state = rt.store.list_runs().unwrap().remove(0);
    assert_eq!(state["budget"]["exhausted"], true, "the budget is used up: {}", state["budget"]);
    rt.execute(&ctx, &run).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !started.load(Ordering::SeqCst) {
        let events = rt.store.read_run(&run).unwrap();
        let refused: Vec<&Value> = events.iter().filter(|e| e["kind"] == "tool.failed").collect();
        assert!(refused.iter().all(|e| !e["payload"]["error"]["code"].as_str().unwrap_or("").ends_with("budget_exhausted")),
            "{budget_id}: the turn was refused for the budget: {refused:?}");
        assert!(std::time::Instant::now() < deadline, "{budget_id}: the agent's turn never started");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let events = rt.store.read_run(&run).unwrap();
    assert!(events.iter().any(|e| e["kind"] == "budget.updated"), "the announcement stays in the log");
    assert!(!events.iter().any(|e| e["payload"]["error"]["code"].as_str().is_some_and(|c| c.ends_with("budget_exhausted"))));
    let stopped = |e: &Value| e["kind"] == "run.cancel.requested" || e["kind"] == "run.cancelled";
    assert!(!events.iter().any(stopped), "{budget_id}: a used-up budget asks for no Stop: {events:?}");
}

#[test]
fn n10_i2_a_used_up_workspace_budget_announces_and_the_turn_still_runs() {
    used_up("workspace.tokens");
}

#[test]
fn n10_i2_a_used_up_run_budget_announces_and_the_turn_still_runs() {
    used_up("run.tokens");
}
