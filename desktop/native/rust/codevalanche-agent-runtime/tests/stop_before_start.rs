// 1.1.19 (LOT2 0002): a Stop pressed while the turn is still being prepared,
// before the AI app's process exists, ends the run at once as stopped
// (`run.cancelled`), never as a failure, and whatever the preparation reports
// afterwards finds the run closed.
include!("support/run_runtime.rs");
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// A model acquisition (the provider's preparation) that never answers until
/// the person's Stop reaches it, then gives up.
struct PreparingPort {
    entered: Arc<AtomicBool>,
    saw_stop: Arc<AtomicBool>,
}
impl NativeAiPort for PreparingPort {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("admission must not invoke model")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        self.entered.store(true, Ordering::SeqCst);
        let end = Instant::now() + Duration::from_secs(10);
        while !request.stop.load(Ordering::SeqCst) {
            assert!(Instant::now() < end, "the preparation never saw the Stop");
            std::thread::sleep(Duration::from_millis(5));
        }
        self.saw_stop.store(true, Ordering::SeqCst);
        Err(AgentError::new(409, "fixture_preparation_aborted", "fixture_preparation_aborted"))
    }
}

fn kinds(runtime: &NativeRuntime, run: &str) -> Vec<String> {
    runtime.store.read_run(run).unwrap().iter().map(|e| e["kind"].as_str().unwrap_or("").to_owned()).collect()
}

#[test]
fn a_stop_while_the_harness_is_prepared_ends_the_run_at_once_as_stopped() {
    let (_temp, mut runtime, ctx, run, _log) = execution_fixture(Arc::new(CompletedActor), false);
    let entered = Arc::new(AtomicBool::new(false));
    let saw_stop = Arc::new(AtomicBool::new(false));
    Arc::get_mut(&mut runtime).unwrap().services.ai = Arc::new(PreparingPort { entered: entered.clone(), saw_stop: saw_stop.clone() });
    runtime.execute(&ctx, &run).unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    while !entered.load(Ordering::SeqCst) {
        assert!(Instant::now() < end, "the turn never began its preparation");
        std::thread::sleep(Duration::from_millis(5));
    }
    // No process exists: the Stop closes the run itself, before the preparation answers.
    let stopped = runtime.cancel(&ctx, &run, "user").unwrap();
    let view = stopped.try_value().unwrap();
    assert_eq!(view["status"], "cancelled", "{view}");
    let journal = kinds(&runtime, &run);
    assert!(!journal.iter().any(|k| k == "tool.started"), "{journal:?}");
    assert_eq!(journal.iter().filter(|k| matches!(k.as_str(), "run.cancelled" | "run.failed" | "run.finished")).collect::<Vec<_>>(), ["run.cancelled"]);
    // The preparation unwinds on the same Stop; what it reports changes nothing.
    wait_settled(&runtime, &ctx, &run);
    assert!(saw_stop.load(Ordering::SeqCst));
    let after = kinds(&runtime, &run);
    assert_eq!(after.iter().filter(|k| matches!(k.as_str(), "run.cancelled" | "run.failed" | "run.finished")).collect::<Vec<_>>(), ["run.cancelled"], "{after:?}");
    assert_eq!(runtime.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "cancelled");
}
