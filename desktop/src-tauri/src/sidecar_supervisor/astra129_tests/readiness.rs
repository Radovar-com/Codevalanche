use crate::sidecar_supervisor::demand::{DemandConfig, NodeDemand};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc,
    },
    thread,
    time::Duration,
};
fn controller() -> Arc<NodeDemand> {
    NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::ZERO,
            wait_timeout: Duration::from_millis(300),
        },
        true,
        Arc::new(|| Ok(())),
        Arc::new(|| Ok(())),
    )
}
#[test]
fn requests_wait_for_generation_and_session_proof_before_returning_ready() {
    let d = controller();
    d.require_readiness();
    let ready = Arc::new(AtomicBool::new(false));
    let rc = ready.clone();
    let (probed, probes) = mpsc::channel();
    d.set_readiness_probe(Arc::new(move || {
        let _ = probed.send(());
        Ok(rc.load(Ordering::SeqCst))
    }));
    let dc = d.clone();
    let finished = Arc::new(AtomicBool::new(false));
    let fc = finished.clone();
    let waiter = thread::spawn(move || {
        dc.wait_ready().unwrap();
        fc.store(true, Ordering::SeqCst);
    });
    // Two unready answers: the waiter asked again instead of returning.
    for _ in 0..2 {
        probes.recv_timeout(Duration::from_secs(5)).unwrap();
    }
    assert!(!finished.load(Ordering::SeqCst));
    ready.store(true, Ordering::SeqCst);
    waiter.join().unwrap();
}
#[test]
fn each_request_rechecks_the_current_process_generation() {
    let d = controller();
    d.require_readiness();
    let calls = Arc::new(AtomicUsize::new(0));
    let cc = calls.clone();
    d.set_readiness_probe(Arc::new(move || {
        cc.fetch_add(1, Ordering::SeqCst);
        Ok(true)
    }));
    d.wait_ready().unwrap();
    d.wait_ready().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    d.readiness_epoch().fetch_add(1, Ordering::SeqCst);
    d.wait_ready().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}
#[test]
fn unconfigured_or_unproven_generation_never_releases_the_barrier() {
    let d = controller();
    d.require_readiness();
    assert!(d.wait_ready().is_err());
}

#[test]
fn a_ready_process_never_caches_an_account_that_became_unready() {
    let d = controller();
    d.require_readiness();
    let account = Arc::new(AtomicBool::new(true));
    let ac = account.clone();
    d.set_readiness_probe(Arc::new(move || Ok(ac.load(Ordering::SeqCst))));
    d.wait_ready().unwrap();
    account.store(false, Ordering::SeqCst);
    assert!(
        d.wait_ready().is_err(),
        "stale account readiness escaped the queue"
    );
}

#[test]
fn an_old_native_cookie_cannot_cross_a_preparation_wait() {
    let d = controller();
    let origin = "http://127.0.0.1:41291";
    crate::sidecar_supervisor::demand_registry::register_session(
        origin,
        &d,
        Arc::new(|| Some("new-cookie".into())),
    );
    assert!(
        !crate::sidecar_supervisor::demand_registry::session_matches(
            origin,
            "old-cookie"
        )
    );
    assert!(
        crate::sidecar_supervisor::demand_registry::session_matches(origin, "new-cookie")
    );
}

#[test]
fn only_trusted_private_preparation_paths_bypass_the_readiness_wait() {
    let d = controller();
    d.require_readiness();
    d.set_readiness_probe(Arc::new(|| Ok(false)));
    let origin = "http://127.0.0.1:41292";
    crate::sidecar_supervisor::demand_registry::register(origin, &d);
    assert!(
        crate::sidecar_supervisor::demand_registry::acquire_for_request(
            origin,
            "/api/codevalanche-desktop/backend-lifecycle/bootstrap",
            true
        )
        .is_ok()
    );
    assert!(
        crate::sidecar_supervisor::demand_registry::acquire_for_request(
            origin,
            "/api/codevalanche-desktop/backend-lifecycle/bootstrap",
            false
        )
        .is_err()
    );
    assert!(
        crate::sidecar_supervisor::demand_registry::acquire_for_request(
            origin,
            "/api/mutation",
            true
        )
        .is_err()
    );
}

#[test]
fn the_beats_own_prompt_queue_wake_never_wakes_node_or_extends_its_idle_window() {
    use crate::sidecar_supervisor::{
        demand::{DemandPhase, IdleObservation},
        demand_registry::{acquire_for_request, register},
    };
    const TICK: &str = "/api/codevalanche-desktop/prompt-queue/tick";
    let wakes = Arc::new(AtomicUsize::new(0));
    let d = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_millis(200),
            wait_timeout: Duration::from_millis(300),
        },
        true,
        {
            let wakes = wakes.clone();
            Arc::new(move || {
                wakes.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        },
        Arc::new(|| Ok(())),
    );
    d.set_observer(Arc::new(|| IdleObservation::Idle));
    // No earlier than the node's last activity; the beat comes strictly after.
    let created = std::time::Instant::now();
    let origin = "http://127.0.0.1:41293";
    register(origin, &d);
    super::after(created);
    drop(acquire_for_request(origin, TICK, true).unwrap());
    assert_eq!(d.try_sleep(created + Duration::from_millis(200)), Ok(true), "the beat's wake kept Node awake");
    assert!(acquire_for_request(origin, TICK, true).is_err());
    assert_eq!((d.phase(), wakes.load(Ordering::SeqCst)), (DemandPhase::Dormant, 0));
    // The same path without the private factors is ordinary demand.
    drop(acquire_for_request(origin, TICK, false).unwrap());
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
    assert_eq!(d.try_sleep(std::time::Instant::now()), Ok(false));
    d.stop();
}

#[test]
fn the_shells_readiness_probe_never_extends_the_idle_window_of_a_running_node() {
    use crate::sidecar_supervisor::{
        demand::{DemandPhase, IdleObservation},
        demand_registry::{acquire_for_request, register},
    };
    const READY: &str = "/api/codevalanche-desktop/node-lifecycle/ready";
    let wakes = Arc::new(AtomicUsize::new(0));
    let d = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_millis(200),
            wait_timeout: Duration::from_millis(300),
        },
        true,
        {
            let wakes = wakes.clone();
            Arc::new(move || {
                wakes.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        },
        Arc::new(|| Ok(())),
    );
    d.set_observer(Arc::new(|| IdleObservation::Idle));
    // No earlier than the node's last activity; the probe comes strictly after.
    let created = std::time::Instant::now();
    let origin = "http://127.0.0.1:41294";
    register(origin, &d);
    super::after(created);
    drop(acquire_for_request(origin, READY, true).unwrap());
    assert_eq!(d.try_sleep(created + Duration::from_millis(200)), Ok(true), "the probe kept Node awake");
    // On a dormant Node the probe is ordinary admission and still wakes it.
    drop(acquire_for_request(origin, READY, true).unwrap());
    assert_eq!((d.phase(), wakes.load(Ordering::SeqCst)), (DemandPhase::Running, 1));
    d.stop();
}
