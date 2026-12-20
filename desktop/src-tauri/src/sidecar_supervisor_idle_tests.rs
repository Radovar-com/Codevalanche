use super::*;

fn voluntary_switches() -> u64 {
    std::fs::read_to_string("/proc/thread-self/status")
        .expect("Linux thread status")
        .lines()
        .find_map(|line| line.strip_prefix("voluntary_ctxt_switches:")
            .and_then(|value| value.trim().parse().ok()))
        .expect("voluntary scheduling counter")
}

#[test]
fn astra57_idle_delay_does_not_poll_the_shutdown_flag() {
    let stop = AtomicBool::new(false);
    let before = voluntary_switches();
    assert!(interruptible_sleep(Duration::from_millis(250), &stop));
    let switches = voluntary_switches() - before;
    assert!(switches <= 2, "one idle exit-check delay woke {switches} times");
}

struct IdleChild;
impl SupervisedChild for IdleChild {
    fn pid(&self) -> u32 { 1 }
    fn exit_code(&self) -> Option<u32> { None }
}

#[test]
fn astra57_shutdown_interrupts_a_long_monitor_delay() {
    let policy = SupervisorPolicy { poll_interval: Duration::from_secs(5), ..SupervisorPolicy::default() };
    let mut supervisor = SidecarSupervisor::adopt_with_policy(
        Box::new(IdleChild), Arc::new(|_| Err("unexpected replacement".into())), policy,
    );
    thread::sleep(Duration::from_millis(50));
    let started = Instant::now();
    supervisor.shutdown();
    assert!(started.elapsed() < Duration::from_millis(250), "shutdown waited for the polling deadline");
}

/// FN-8: a native payload has no Node backend. A request that still reaches
/// Node is refused with that reason before any readiness probe, bootstrap
/// handoff (`backend-lifecycle/bootstrap`) or `node-lifecycle/*` call can run,
/// the crash budget is untouched, and the next request is refused the same way.
#[test]
fn fn8_a_payload_without_node_refuses_every_wake_before_any_lifecycle_call() {
    use std::sync::atomic::AtomicUsize;
    let launches = Arc::new(AtomicUsize::new(0));
    let counted = launches.clone();
    let supervisor = SidecarSupervisor::dormant(
        Arc::new(move |_| {
            counted.fetch_add(1, Ordering::SeqCst);
            None.ok_or_else(|| crate::bootstrap::payload::NODE_BACKEND_NOT_PACKAGED.to_owned())
        }),
        SupervisorPolicy::default(),
        demand::DemandConfig::from_values(Some("1"), None),
    );
    let demand = supervisor.node_demand().expect("on-demand supervisor");
    demand.require_readiness();
    let probes = Arc::new(AtomicUsize::new(0));
    let probed = probes.clone();
    demand.set_readiness_probe(Arc::new(move || {
        probed.fetch_add(1, Ordering::SeqCst);
        Ok(true)
    }));
    for _ in 0..2 {
        let started = Instant::now();
        let refused = demand.acquire().err().expect("refused wake");
        assert_eq!(refused, crate::bootstrap::payload::NODE_BACKEND_NOT_PACKAGED);
        assert!(started.elapsed() < Duration::from_secs(5), "refusal waited for the wake timeout");
    }
    assert_eq!(probes.load(Ordering::SeqCst), 0, "no readiness/lifecycle call without a backend");
    assert_eq!(demand.phase(), demand::DemandPhase::Dormant);
    let status = supervisor.status().snapshot();
    assert_eq!((status.restart_attempt, status.restarts_total), (0, 0));
    assert_eq!(supervisor.status().pid.load(Ordering::Acquire), 0);
    assert_eq!(launches.load(Ordering::SeqCst), 2);
}
