use crate::sidecar_supervisor::{
    demand::{DemandConfig, DemandPhase, IdleObservation},
    SidecarLaunch, SidecarPhase, SidecarSupervisor, SupervisedChild, SupervisorPolicy,
};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

struct Child {
    pid: u32,
}
impl SupervisedChild for Child {
    fn pid(&self) -> u32 {
        self.pid
    }
    fn exit_code(&self) -> Option<u32> {
        None
    }
}
fn config() -> DemandConfig {
    DemandConfig {
        enabled: true,
        idle_timeout: Duration::ZERO,
        wait_timeout: Duration::from_secs(1),
    }
}
fn launcher(calls: Arc<AtomicUsize>) -> SidecarLaunch {
    Arc::new(move |_: &AtomicBool| {
        Ok(Box::new(Child {
            pid: 100 + calls.fetch_add(1, Ordering::SeqCst) as u32,
        }))
    })
}
#[test]
fn cold_node_is_dormant_and_first_request_wakes_without_spending_crash_budget() {
    let calls = Arc::new(AtomicUsize::new(0));
    let supervisor = SidecarSupervisor::dormant(
        launcher(calls.clone()),
        SupervisorPolicy::default(),
        config(),
    );
    let demand = supervisor.node_demand().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert_eq!(supervisor.pid(), 0);
    assert_eq!(demand.phase(), DemandPhase::Dormant);
    let lease = demand.acquire().unwrap();
    assert_eq!(supervisor.snapshot().phase, SidecarPhase::Healthy);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(supervisor.snapshot().restart_attempt, 0);
    assert_eq!(supervisor.snapshot().restarts_total, 0);
    drop(lease);
}
#[test]
fn intentional_sleep_and_second_wake_do_not_consume_crash_budget() {
    let calls = Arc::new(AtomicUsize::new(0));
    let supervisor = SidecarSupervisor::dormant(
        launcher(calls.clone()),
        SupervisorPolicy::default(),
        config(),
    );
    let demand = supervisor.node_demand().unwrap();
    demand.set_observer(Arc::new(|| IdleObservation::Idle));
    let lease = demand.acquire().unwrap();
    assert!(!demand.try_sleep(Instant::now()).unwrap());
    drop(lease);
    assert!(demand.try_sleep(Instant::now()).unwrap());
    assert_eq!(supervisor.pid(), 0);
    assert_eq!(demand.phase(), DemandPhase::Dormant);
    let _lease = demand.acquire().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(supervisor.snapshot().restart_attempt, 0);
    assert_eq!(supervisor.snapshot().restarts_total, 0);
}
#[test]
fn default_observation_never_stops_a_woken_node() {
    let calls = Arc::new(AtomicUsize::new(0));
    let supervisor =
        SidecarSupervisor::dormant(launcher(calls), SupervisorPolicy::default(), config());
    let demand = supervisor.node_demand().unwrap();
    drop(demand.acquire().unwrap());
    assert!(!demand.try_sleep(Instant::now()).unwrap());
    assert_eq!(supervisor.snapshot().phase, SidecarPhase::Healthy);
}
#[test]
fn legacy_adoption_never_enables_demand() {
    let calls = Arc::new(AtomicUsize::new(0));
    let supervisor = SidecarSupervisor::adopt(Box::new(Child { pid: 9 }), launcher(calls.clone()));
    assert!(supervisor.node_demand().is_none());
    assert_eq!(supervisor.pid(), 9);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[test]
fn a_crash_retirement_cannot_race_an_idle_sleep_into_a_second_owner() {
    struct CrashChild {
        exit: Arc<AtomicBool>,
    }
    impl SupervisedChild for CrashChild {
        fn pid(&self) -> u32 {
            201
        }
        fn exit_code(&self) -> Option<u32> {
            self.exit.load(Ordering::SeqCst).then_some(1)
        }
    }
    let exit = Arc::new(AtomicBool::new(false));
    let ec = exit.clone();
    let calls = Arc::new(AtomicUsize::new(0));
    let lc = calls.clone();
    let (launched, launches) = std::sync::mpsc::channel();
    let supervisor = SidecarSupervisor::dormant(
        Arc::new(move |_| {
            let first = lc.fetch_add(1, Ordering::SeqCst) == 0;
            let _ = launched.send(());
            Ok(if first {
                Box::new(CrashChild { exit: ec.clone() }) as Box<dyn SupervisedChild>
            } else {
                Box::new(Child { pid: 202 })
            })
        }),
        SupervisorPolicy {
            poll_interval: Duration::from_millis(2),
            backoff: [Duration::ZERO; 3],
            ..SupervisorPolicy::default()
        },
        config(),
    );
    let demand = supervisor.node_demand().unwrap();
    demand.set_observer(Arc::new(|| IdleObservation::Idle));
    drop(demand.acquire().unwrap());
    launches.try_recv().expect("the first launch");
    let slept = Arc::new(AtomicBool::new(false));
    let sc = slept.clone();
    let dc = demand.clone();
    let attempted = Arc::new(AtomicBool::new(false));
    let ac = attempted.clone();
    super::observe_lifecycle(
        &supervisor,
        Arc::new(move |ready| {
            if !ready && !ac.swap(true, Ordering::SeqCst) {
                sc.store(
                    dc.try_sleep(Instant::now()).unwrap_or(false),
                    Ordering::SeqCst,
                );
            }
        }),
    );
    exit.store(true, Ordering::SeqCst);
    launches
        .recv_timeout(Duration::from_secs(1))
        .expect("crash recovery launched the second owner");
    assert!(
        !slept.load(Ordering::SeqCst),
        "sleep committed while crash recovery owned retirement"
    );
    assert_eq!(demand.phase(), DemandPhase::Running);
    let _lease = demand.acquire().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
