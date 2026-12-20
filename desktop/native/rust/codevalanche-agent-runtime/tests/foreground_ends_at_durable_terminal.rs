//! B (1.1.85.2 Linux): after a finished turn and after Stop, the composer kept
//! "Working" and Stop 25-90 s although `run.finished` / `run.cancelled` were
//! already durable. The Send stream (and `/run`) answer when the foreground
//! cycle ends; that cycle ended only when the worker thread did, after the
//! host's settlement / physical-closure proof. The cycle now ends once the
//! terminal event, its transcript and quota are written under the gate.
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    runtime::{
        AdmissionGuard, AdmissionRequest, NativeRunHost, RunReservation, RunScope,
    },
    AgentContext, AgentResult,
};
use serde_json::Value;
use std::sync::{
    mpsc::{channel, sync_channel, Receiver, SyncSender},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

static SETTLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// A host whose settlement blocks (the Linux proof waiting for the kept
/// provider process) until the test releases it.
struct SlowSettleHost {
    inner: Arc<dyn NativeRunHost>,
    entered: SyncSender<()>,
    release: Arc<Mutex<Receiver<()>>>,
}
impl NativeRunHost for SlowSettleHost {
    fn lock_admission(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.inner.lock_admission(ctx, scope)
    }
    fn reserve(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        Ok(Arc::new(SlowSettle {
            inner: self.inner.reserve(ctx, request)?,
            entered: self.entered.clone(),
            release: self.release.clone(),
        }))
    }
    fn recover(&self, ctx: &AgentContext, scope: &RunScope, binding: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        self.inner.recover(ctx, scope, binding)
    }
    fn retained_handoff(
        &self,
        ctx: &AgentContext,
        previous: &dyn RunReservation,
        next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>> {
        self.inner.retained_handoff(ctx, previous, next)
    }
}
struct SlowSettle {
    inner: Arc<dyn RunReservation>,
    entered: SyncSender<()>,
    release: Arc<Mutex<Receiver<()>>>,
}
impl RunReservation for SlowSettle {
    fn binding(&self) -> Value { self.inner.binding() }
    fn initial_policy(&self) -> AgentResult<Value> { self.inner.initial_policy() }
    fn assert_current(&self) -> AgentResult<()> { self.inner.assert_current() }
    fn request_stop(&self, answered: bool) -> AgentResult<()> { self.inner.request_stop(answered) }
    fn revoke(&self) -> AgentResult<()> { self.inner.revoke() }
    fn actor_authority(&self) -> Arc<dyn codevalanche_agent_runtime::actors::ActorAuthority> { self.inner.actor_authority() }
    fn helper_runner(&self) -> Arc<dyn codevalanche_agent_process::HelperRunner> { self.inner.helper_runner() }
    fn authorize_effect(&self, capability: &str, input: &Value) -> AgentResult<()> { self.inner.authorize_effect(capability, input) }
    fn settle(&self, closure_confirmed: bool, retained: bool) -> AgentResult<()> {
        let _ = self.entered.try_send(());
        let _ = self.release.lock().unwrap().recv_timeout(Duration::from_secs(10));
        let settled = self.inner.settle(closure_confirmed, retained);
        SETTLED.store(true, std::sync::atomic::Ordering::SeqCst);
        settled
    }
}

#[test]
fn the_foreground_ends_at_the_durable_terminal_not_after_the_host_settlement() {
    let (entered, settling) = sync_channel(1);
    let (release, released) = channel();
    let released = Arc::new(Mutex::new(released));
    let (_temp, runtime, ctx, id, log) = runtime_fixture::execution_fixture_with_host(
        Arc::new(runtime_fixture::CompletedActor),
        false,
        |inner| Arc::new(SlowSettleHost { inner, entered, release: released.clone() }),
    );
    runtime.execute(&ctx, &id).unwrap();
    settling
        .recv_timeout(Duration::from_secs(5))
        .expect("the worker reaches the host settlement");
    // The host is still settling (on Linux: proving the kept process tree).
    let started = Instant::now();
    let mut running = true;
    while started.elapsed() < Duration::from_secs(3) {
        running = runtime.execution_status(&ctx, &id).unwrap().running;
        if !running {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let events = runtime.store.read_run(&id).unwrap();
    let transcript = format!("persist:assistant:desktop-run-assistant:{id}");
    let written = log.lock().unwrap().iter().any(|line| line == &transcript);
    release.send(()).unwrap();
    assert!(
        !running,
        "the Send stream / composer must be free while only the host settlement is pending"
    );
    assert!(events.iter().any(|e| e["kind"] == "run.finished"), "never before the terminal event is durable");
    assert!(written, "never before the turn's transcript row is written");
    // The settlement itself still runs to its end afterwards.
    let until = Instant::now();
    while !SETTLED.load(std::sync::atomic::Ordering::SeqCst) {
        assert!(until.elapsed() < Duration::from_secs(5), "the host settlement completes");
        std::thread::sleep(Duration::from_millis(10));
    }
}
