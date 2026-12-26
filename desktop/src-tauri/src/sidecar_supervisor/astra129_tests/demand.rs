use crate::sidecar_supervisor::demand::{
    observation_in_progress, DemandConfig, DemandPhase, IdleObservation, NodeDemand,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Barrier};
use std::thread;
use std::time::{Duration, Instant};

fn config() -> DemandConfig {
    DemandConfig {
        enabled: true,
        idle_timeout: Duration::from_millis(1),
        wait_timeout: Duration::from_secs(2),
    }
}

#[test]
fn default_is_disabled_and_only_the_literal_one_enables_demand() {
    for flag in [None, Some(""), Some("0"), Some("true"), Some(" 1 ")] {
        assert!(!DemandConfig::from_values(flag, None).enabled);
    }
    let enabled = DemandConfig::from_values(Some("1"), None);
    assert!(enabled.enabled);
    assert_eq!(enabled.idle_timeout, Duration::from_secs(300));
    for invalid in ["0", "-1", "1.5", "1441", "inf", ""] {
        assert_eq!(
            DemandConfig::from_values(Some("1"), Some(invalid)).idle_timeout,
            Duration::from_secs(300)
        );
    }
    assert_eq!(
        DemandConfig::from_values(Some("1"), Some("3")).idle_timeout,
        Duration::from_secs(180)
    );
}

#[test]
fn eight_admitted_requests_share_one_cold_wake() {
    let wakes = Arc::new(AtomicUsize::new(0));
    let wake_count = wakes.clone();
    let (wake_started, started) = mpsc::channel();
    let (release_wake, released) = mpsc::channel();
    let released = std::sync::Mutex::new(released);
    let node = NodeDemand::new(
        config(),
        false,
        Arc::new(move || {
            wake_count.fetch_add(1, Ordering::SeqCst);
            wake_started.send(()).unwrap();
            released.lock().unwrap().recv().unwrap();
            Ok(())
        }),
        Arc::new(|| Ok(())),
    );
    let start = Arc::new(Barrier::new(9));
    let keep = Arc::new(Barrier::new(9));
    let handles = (0..8)
        .map(|_| {
            let node = node.clone();
            let start = start.clone();
            let keep = keep.clone();
            thread::spawn(move || {
                start.wait();
                let lease = node.acquire().unwrap();
                keep.wait();
                drop(lease);
            })
        })
        .collect::<Vec<_>>();
    start.wait();
    started.recv_timeout(Duration::from_secs(1)).unwrap();
    let until = Instant::now() + Duration::from_secs(1);
    while node.active_count() != 8 && Instant::now() < until {
        thread::yield_now();
    }
    assert_eq!(node.active_count(), 8);
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
    release_wake.send(()).unwrap();
    keep.wait();
    for handle in handles {
        handle.join().unwrap();
    }
    assert_eq!(node.phase(), DemandPhase::Running);
    assert_eq!(node.active_count(), 0);
}

#[test]
fn a_response_lease_keeps_node_awake_until_its_body_is_released() {
    let sleeps = Arc::new(AtomicUsize::new(0));
    let count = sleeps.clone();
    let node = NodeDemand::new(
        config(),
        true,
        Arc::new(|| Ok(())),
        Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
    );
    node.set_observer(Arc::new(|| IdleObservation::Idle));
    let response_body = node.acquire().unwrap();
    assert!(!node
        .try_sleep(Instant::now() + Duration::from_secs(1))
        .unwrap());
    assert_eq!(sleeps.load(Ordering::SeqCst), 0);
    drop(response_body);
    assert!(node
        .try_sleep(Instant::now() + Duration::from_secs(1))
        .unwrap());
    assert_eq!(sleeps.load(Ordering::SeqCst), 1);
    assert_eq!(node.phase(), DemandPhase::Dormant);
}

#[test]
fn unknown_or_busy_observation_keeps_node_awake() {
    let sleeps = Arc::new(AtomicUsize::new(0));
    let count = sleeps.clone();
    let node = NodeDemand::new(
        config(),
        true,
        Arc::new(|| Ok(())),
        Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
    );
    let future = Instant::now() + Duration::from_secs(1);
    assert!(!node.try_sleep(future).unwrap());
    node.set_observer(Arc::new(|| IdleObservation::Busy));
    assert!(!node.try_sleep(future).unwrap());
    node.set_observer(Arc::new(|| IdleObservation::Unknown));
    assert!(!node.try_sleep(future).unwrap());
    assert_eq!(sleeps.load(Ordering::SeqCst), 0);
}

#[test]
fn observer_scope_is_thread_local_and_cleared_after_a_panicking_observer() {
    let node = NodeDemand::new(config(), true, Arc::new(|| Ok(())), Arc::new(|| Ok(())));
    node.set_observer(Arc::new(|| {
        assert!(observation_in_progress());
        assert!(!thread::spawn(observation_in_progress).join().unwrap());
        panic!("observer_failed");
    }));
    assert!(!observation_in_progress());
    assert!(!node
        .try_sleep(Instant::now() + Duration::from_secs(1))
        .unwrap());
    assert!(!observation_in_progress());
    assert_eq!(node.phase(), DemandPhase::Running);
}

#[test]
fn an_admitted_request_cancels_sleep_while_the_blocker_observation_is_in_flight() {
    let sleeps = Arc::new(AtomicUsize::new(0));
    let count = sleeps.clone();
    let node = NodeDemand::new(
        config(),
        true,
        Arc::new(|| Ok(())),
        Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
    );
    let (observing, observed) = mpsc::channel();
    let (release, released) = mpsc::channel();
    let released = std::sync::Mutex::new(released);
    node.set_observer(Arc::new(move || {
        observing.send(()).unwrap();
        released.lock().unwrap().recv().unwrap();
        IdleObservation::Idle
    }));
    let sleeper = {
        let node = node.clone();
        thread::spawn(move || node.try_sleep(Instant::now() + Duration::from_secs(1)))
    };
    observed.recv_timeout(Duration::from_secs(1)).unwrap();
    let caller = {
        let node = node.clone();
        thread::spawn(move || node.acquire())
    };
    let until = Instant::now() + Duration::from_secs(1);
    while node.active_count() != 1 && Instant::now() < until {
        thread::yield_now();
    }
    assert_eq!(node.active_count(), 1);
    release.send(()).unwrap();
    assert!(!sleeper.join().unwrap().unwrap());
    drop(caller.join().unwrap().unwrap());
    assert_eq!(sleeps.load(Ordering::SeqCst), 0);
}

#[test]
fn a_request_arriving_after_stop_begins_waits_for_sleep_then_wakes() {
    let wakes = Arc::new(AtomicUsize::new(0));
    let count = wakes.clone();
    let (sleeping, started) = mpsc::channel();
    let (release, released) = mpsc::channel();
    let released = std::sync::Mutex::new(released);
    let node = NodeDemand::new(
        config(),
        true,
        Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
        Arc::new(move || {
            sleeping.send(()).unwrap();
            released.lock().unwrap().recv().unwrap();
            Ok(())
        }),
    );
    node.set_observer(Arc::new(|| IdleObservation::Idle));
    let sleeper = {
        let node = node.clone();
        thread::spawn(move || node.try_sleep(Instant::now() + Duration::from_secs(1)))
    };
    started.recv_timeout(Duration::from_secs(1)).unwrap();
    let caller = {
        let node = node.clone();
        thread::spawn(move || node.acquire())
    };
    let until = Instant::now() + Duration::from_secs(1);
    while node.active_count() != 1 && Instant::now() < until {
        thread::yield_now();
    }
    assert_eq!(node.active_count(), 1);
    assert_eq!(wakes.load(Ordering::SeqCst), 0);
    release.send(()).unwrap();
    assert!(sleeper.join().unwrap().unwrap());
    drop(caller.join().unwrap().unwrap());
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
}

#[test]
fn a_failed_wake_releases_admission_and_a_later_request_can_retry() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let count = attempts.clone();
    let node = NodeDemand::new(
        config(),
        false,
        Arc::new(move || {
            if count.fetch_add(1, Ordering::SeqCst) == 0 {
                Err("launch_failed".into())
            } else {
                Ok(())
            }
        }),
        Arc::new(|| Ok(())),
    );
    assert_eq!(node.acquire().err().as_deref(), Some("launch_failed"));
    assert_eq!(node.active_count(), 0);
    assert_eq!(node.phase(), DemandPhase::Dormant);
    drop(node.acquire().unwrap());
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}

#[test]
fn an_old_launch_failure_never_rejects_requests_queued_during_a_later_sleep() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let count = attempts.clone();
    let (sleeping, started) = mpsc::channel();
    let (release, released) = mpsc::channel();
    let released = std::sync::Mutex::new(released);
    let node = NodeDemand::new(
        config(),
        false,
        Arc::new(move || {
            if count.fetch_add(1, Ordering::SeqCst) == 0 {
                Err("old_launch_failure".into())
            } else {
                Ok(())
            }
        }),
        Arc::new(move || {
            sleeping.send(()).unwrap();
            released.lock().unwrap().recv().unwrap();
            Ok(())
        }),
    );
    assert_eq!(node.acquire().err().as_deref(), Some("old_launch_failure"));
    drop(node.acquire().unwrap());
    node.set_observer(Arc::new(|| IdleObservation::Idle));
    for _ in 0..32 {
        // The sleep-owning thread immediately admits another request when its
        // stop finishes, before queued waiters necessarily get their CPU turn.
        let sleeper = {
            let node = node.clone();
            thread::spawn(move || {
                node.try_sleep(Instant::now() + Duration::from_secs(1))
                    .unwrap();
                node.acquire()
            })
        };
        started.recv_timeout(Duration::from_secs(1)).unwrap();
        let queued = {
            let node = node.clone();
            thread::spawn(move || node.acquire())
        };
        let until = Instant::now() + Duration::from_secs(1);
        while node.active_count() != 1 && Instant::now() < until {
            thread::yield_now();
        }
        assert_eq!(node.active_count(), 1);
        release.send(()).unwrap();
        drop(
            sleeper
                .join()
                .unwrap()
                .expect("a successful later wake retired the old launch failure"),
        );
        drop(queued.join().unwrap().unwrap());
    }
}

#[test]
fn timed_out_requests_do_not_start_a_second_launcher() {
    let mut bounded = config();
    bounded.wait_timeout = Duration::from_millis(20);
    let wakes = Arc::new(AtomicUsize::new(0));
    let count = wakes.clone();
    let (release, released) = mpsc::channel();
    let released = std::sync::Mutex::new(released);
    let (starting, started) = mpsc::channel();
    let starting = std::sync::Mutex::new(starting);
    let node = NodeDemand::new(
        bounded,
        false,
        Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
            let _ = starting.lock().unwrap().send(());
            released.lock().unwrap().recv().unwrap();
            Ok(())
        }),
        Arc::new(|| Ok(())),
    );
    assert_eq!(
        node.acquire().err().as_deref(),
        Some("node_demand_wake_timeout")
    );
    assert_eq!(
        node.acquire().err().as_deref(),
        Some("node_demand_wake_timeout")
    );
    // Both requests time out in 20 ms; under load the launcher thread may
    // start only after that. Wait for its start, not for a count read at once.
    started
        .recv_timeout(Duration::from_secs(5))
        .expect("the first request started the launcher");
    assert!(started.try_recv().is_err(), "the second request started a launcher");
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
    assert_eq!(node.active_count(), 0);
    release.send(()).unwrap();
    let until = Instant::now() + Duration::from_secs(1);
    while node.phase() != DemandPhase::Running && Instant::now() < until {
        thread::yield_now();
    }
    drop(node.acquire().unwrap());
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
}

#[test]
fn stop_releases_a_request_waiting_for_a_wake_without_waiting_for_the_launcher() {
    let (waking, started) = mpsc::channel();
    let (release, released) = mpsc::channel();
    let released = std::sync::Mutex::new(released);
    let node = NodeDemand::new(
        config(),
        false,
        Arc::new(move || {
            waking.send(()).unwrap();
            released.lock().unwrap().recv().unwrap();
            Ok(())
        }),
        Arc::new(|| Ok(())),
    );
    let caller = {
        let node = node.clone();
        thread::spawn(move || node.acquire())
    };
    started.recv_timeout(Duration::from_secs(1)).unwrap();
    node.stop();
    assert_eq!(
        caller.join().unwrap().err().as_deref(),
        Some("node_demand_stopped")
    );
    assert_eq!(node.active_count(), 0);
    release.send(()).unwrap();
    assert_eq!(node.phase(), DemandPhase::Stopped);
}

#[test]
fn stopping_wakes_waiters_and_prevents_future_admission() {
    let node = NodeDemand::new(config(), true, Arc::new(|| Ok(())), Arc::new(|| Ok(())));
    let lease = node.acquire().unwrap();
    node.stop();
    assert_eq!(node.acquire().err().as_deref(), Some("node_demand_stopped"));
    drop(lease);
    assert_eq!(node.active_count(), 0);
    assert_eq!(node.phase(), DemandPhase::Stopped);
}

#[test]
fn disabled_controller_never_wakes_or_sleeps_the_legacy_process() {
    let calls = Arc::new(AtomicUsize::new(0));
    let wake = calls.clone();
    let sleep = calls.clone();
    let node = NodeDemand::new(
        DemandConfig::from_values(None, None),
        true,
        Arc::new(move || {
            wake.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
        Arc::new(move || {
            sleep.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
    );
    node.set_observer(Arc::new(|| IdleObservation::Idle));
    drop(node.acquire().unwrap());
    assert!(!node
        .try_sleep(Instant::now() + Duration::from_secs(86_400))
        .unwrap());
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[test]
fn a_background_poll_never_wakes_node_and_never_extends_the_idle_window() {
    let wakes = Arc::new(AtomicUsize::new(0));
    let wake_count = wakes.clone();
    let idle = DemandConfig {
        idle_timeout: Duration::from_millis(200),
        ..config()
    };
    let dormant = NodeDemand::new(
        idle,
        false,
        Arc::new(move || {
            wake_count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
        Arc::new(|| Ok(())),
    );
    assert_eq!(
        dormant.acquire_background().err().as_deref(),
        Some("node_demand_background_dormant")
    );
    assert_eq!(dormant.phase(), DemandPhase::Dormant);
    assert_eq!(dormant.active_count(), 0);
    assert_eq!(wakes.load(Ordering::SeqCst), 0);

    for (background, sleeps) in [(true, true), (false, false)] {
        let node = NodeDemand::new(idle, true, Arc::new(|| Ok(())), Arc::new(|| Ok(())));
        node.set_observer(Arc::new(|| IdleObservation::Idle));
        // `started` is no earlier than the node's last activity; the lease
        // comes strictly after it, so only a lease that counts as activity
        // moves the idle window past `started + idle`.
        let started = Instant::now();
        super::after(started);
        let lease = if background {
            node.acquire_background().unwrap()
        } else {
            node.acquire().unwrap()
        };
        assert_eq!(node.active_count(), 1);
        // While its response is open, even a background poll holds sleep off.
        assert!(!node.try_sleep(started + Duration::from_secs(5)).unwrap());
        drop(lease);
        assert_eq!(node.active_count(), 0);
        assert_eq!(
            node.try_sleep(started + Duration::from_millis(200)).unwrap(),
            sleeps,
            "background={background}"
        );
    }
}
