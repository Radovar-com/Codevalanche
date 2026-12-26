use crate::{
    commands::authorities::node_residency::automation_clock::{retry_delay, NativeAutomationClock},
    sidecar_supervisor::{
        automation_clock::{ClockDocument, ClockStore},
        demand::{DemandConfig, DemandPhase, IdleObservation, NodeDemand},
    },
};
use serde_json::json;
use std::{
    process::{Child, Command},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}
/// Nothing reaches `events` for the whole `window`: a wake or a clock call
/// that should not happen ends the wait at once and fails it.
fn quiet_for(events: &mpsc::Receiver<&'static str>, window: Duration) -> bool {
    matches!(events.recv_timeout(window), Err(RecvTimeoutError::Timeout))
}
fn empty() -> ClockDocument {
    ClockDocument::parse(json!({"schema":"codevalanche.automation-clock@1","capturedAtMs":now(),"timeZone":"UTC","scheduledAutomations":0,"pendingWakes":0,"deadlines":[]})).unwrap()
}
#[test]
fn a_clock_cannot_start_two_native_timer_threads() {
    let root = tempfile::tempdir().unwrap();
    let clock = NativeAutomationClock::new(
        ClockStore::new(root.path().join("clock.json")),
        Arc::new(|| Ok(empty())),
    );
    let demand = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_millis(20),
            wait_timeout: Duration::from_secs(1),
        },
        false,
        Arc::new(|| Ok(())),
        Arc::new(|| Ok(())),
    );
    clock
        .start(
            Arc::downgrade(&demand),
            Duration::from_millis(10),
            Duration::ZERO,
        )
        .unwrap();
    assert!(clock
        .start(
            Arc::downgrade(&demand),
            Duration::from_millis(10),
            Duration::ZERO
        )
        .is_err());
    demand.stop();
}
#[test]
fn real_node_process_sleeps_between_terms_then_native_prewake_retains_the_lease_until_due() {
    let root = tempfile::tempdir().unwrap();
    let child: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
    let wakes = Arc::new(AtomicUsize::new(0));
    let wake_times = Arc::new(Mutex::new(Vec::new()));
    let (sent, events) = mpsc::channel();
    let demand = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_millis(30),
            wait_timeout: Duration::from_secs(3),
        },
        false,
        {
            let child = child.clone();
            let wakes = wakes.clone();
            let times = wake_times.clone();
            let sent = sent.clone();
            Arc::new(move || {
                let process =
                    Command::new(std::env::var("ASTRA133_NODE").unwrap_or_else(|_| "node".into()))
                        .args(["-e", "setInterval(()=>{},1000)"])
                        .spawn()
                        .map_err(|e| e.to_string())?;
                *child.lock().unwrap() = Some(process);
                wakes.fetch_add(1, Ordering::SeqCst);
                times.lock().unwrap().push(now());
                let _ = sent.send("wake");
                Ok(())
            })
        },
        {
            let child = child.clone();
            Arc::new(move || {
                if let Some(mut child) = child.lock().unwrap().take() {
                    child.kill().map_err(|e| e.to_string())?;
                    child.wait().map_err(|e| e.to_string())?;
                }
                Ok(())
            })
        },
    );
    let _closed = super::NodeChildGuard {
        demand: demand.clone(),
        child: child.clone(),
    };
    demand.set_observer(Arc::new(|| IdleObservation::Idle));
    let start = now();
    let due = start + 6500;
    let calls = Arc::new(AtomicUsize::new(0));
    let fired = Arc::new(Mutex::new(Vec::new()));
    let clock = NativeAutomationClock::new(ClockStore::new(root.path().join("clock.json")), {
        let calls = calls.clone();
        let fired = fired.clone();
        Arc::new(move || {
            calls.fetch_add(1, Ordering::SeqCst);
            let _ = sent.send("call");
            if now() >= due {
                fired.lock().unwrap().push(now());
                Ok(empty())
            } else {
                ClockDocument::parse(
                    json!({"schema":"codevalanche.automation-clock@1","capturedAtMs":now(),"timeZone":"UTC","scheduledAutomations":1,"pendingWakes":0,"deadlines":[{"id":"due","kind":"schedule","dueAtMs":due}]}),
                )
            }
        })
    });
    clock
        .start(
            Arc::downgrade(&demand),
            Duration::from_millis(20),
            Duration::ZERO,
        )
        .unwrap();
    assert!(demand.wait_until(Duration::from_secs(3), |_, active| {
        calls.load(Ordering::SeqCst) == 1 && active == 0
    }));
    assert_eq!(events.try_iter().collect::<Vec<_>>(), ["wake", "call"]);
    // The idle threshold is 30 ms: ask as of 50 ms from now instead of waiting.
    assert!(demand
        .try_sleep(Instant::now() + Duration::from_millis(50))
        .unwrap());
    let dormant_start = now();
    let old_pid_absent = child.lock().unwrap().is_none();
    assert!(old_pid_absent);
    assert!(
        quiet_for(&events, Duration::from_millis(650)),
        "Node came back before the prewake"
    );
    assert_eq!(demand.phase(), DemandPhase::Dormant);
    assert_eq!(events.recv_timeout(Duration::from_secs(3)), Ok("wake"));
    let dormant_ms = wake_times.lock().unwrap()[1] - dormant_start;
    assert!(dormant_ms >= 650, "Node remained absent between deadlines");
    assert!(
        wake_times.lock().unwrap()[1] >= due - 5000 && wake_times.lock().unwrap()[1] < due - 4500
    );
    assert!(
        !demand
            .try_sleep(Instant::now() + Duration::from_secs(1))
            .unwrap(),
        "prewake lease prevents sleep before delivery"
    );
    assert_eq!(events.recv_timeout(Duration::from_secs(7)), Ok("call"));
    assert!(demand.wait_until(Duration::from_secs(7), |_, active| {
        fired.lock().unwrap().len() == 1 && active == 0
    }));
    let fired_at = fired.lock().unwrap()[0];
    assert!(fired_at >= due && fired_at < due + 500);
    assert!(demand
        .try_sleep(Instant::now() + Duration::from_millis(50))
        .unwrap());
    assert!(
        quiet_for(&events, Duration::from_millis(100)),
        "the delivered term woke Node or read the inventory again"
    );
    assert_eq!(wakes.load(Ordering::SeqCst), 2);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let receipt = json!({"nodeVersion":Command::new(std::env::var("ASTRA133_NODE").unwrap_or_else(|_|"node".into())).arg("--version").output().map(|o|String::from_utf8_lossy(&o.stdout).trim().to_owned()).unwrap(),"deadlineMs":due,"initialWakeMs":wake_times.lock().unwrap()[0],"prewakeMs":wake_times.lock().unwrap()[1],"dormantNodeAbsentMs":dormant_ms,"deliveryAtMs":fired_at,"wakeCount":2,"deliveries":1,"mode":"real Node child, production demand and native clock; execution callback isolated"});
    println!("ASTRA133_RESIDENCE={receipt}");
    if let Ok(path) = std::env::var("ASTRA133_MEASUREMENT_OUTPUT") {
        std::fs::write(path, serde_json::to_vec_pretty(&receipt).unwrap()).unwrap();
    }
    demand.stop();
    assert!(child.lock().unwrap().is_none());
}

#[test]
fn an_initial_transient_failure_retries_even_when_the_persisted_clock_is_empty() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("clock.json");
    ClockStore::new(path.clone()).replace(&empty()).unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let clock = NativeAutomationClock::new(ClockStore::new(path), {
        let attempts = attempts.clone();
        Arc::new(move || {
            if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                Err("temporary_readiness_failure".into())
            } else {
                Ok(empty())
            }
        })
    });
    let demand = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_secs(60),
            wait_timeout: Duration::from_secs(1),
        },
        true,
        Arc::new(|| Ok(())),
        Arc::new(|| Ok(())),
    );
    clock
        .start(
            Arc::downgrade(&demand),
            Duration::from_millis(10),
            Duration::ZERO,
        )
        .unwrap();
    demand.wait_until(Duration::from_millis(5500), |_, _| {
        attempts.load(Ordering::SeqCst) >= 2
    });
    demand.stop();
    assert_eq!(
        attempts.load(Ordering::SeqCst),
        2,
        "failed inventory must retry before trusting an old empty list"
    );
}

#[test]
fn a_zone_change_during_reconcile_cannot_publish_old_zone_deadlines_as_current() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("clock.json");
    let original = empty();
    ClockStore::new(path.clone()).replace(&original).unwrap();
    let reading = Arc::new(Mutex::new((10000i64, "zone-a".to_owned())));
    let clock = NativeAutomationClock::with_clock(
        ClockStore::new(path.clone()),
        {
            let reading = reading.clone();
            Arc::new(move || {
                reading.lock().unwrap().1 = "zone-b".into();
                let mut doc = empty();
                doc.captured_at_ms = 10000;
                Ok(doc)
            })
        },
        {
            let reading = reading.clone();
            Arc::new(move || reading.lock().unwrap().clone())
        },
    );
    assert!(clock.refresh().is_err());
    assert_eq!(ClockStore::new(path).read().unwrap(), original);
}
#[test]
fn a_clock_step_during_readiness_does_not_wait_for_the_obsolete_prewake_deadline() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("clock.json");
    let doc=ClockDocument::parse(json!({"schema":"codevalanche.automation-clock@1","capturedAtMs":15000,"timeZone":"UTC","scheduledAutomations":1,"pendingWakes":0,"deadlines":[{"id":"a","kind":"schedule","dueAtMs":20000}]})).unwrap();
    ClockStore::new(path.clone()).replace(&doc).unwrap();
    let reading = Arc::new(Mutex::new((15000i64, "zone-a".to_owned())));
    let calls = Arc::new(AtomicUsize::new(0));
    let clock = NativeAutomationClock::with_clock(
        ClockStore::new(path),
        {
            let calls = calls.clone();
            Arc::new(move || {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(empty())
            })
        },
        {
            let reading = reading.clone();
            Arc::new(move || reading.lock().unwrap().clone())
        },
    );
    let demand = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_secs(60),
            wait_timeout: Duration::from_secs(1),
        },
        false,
        {
            let reading = reading.clone();
            Arc::new(move || {
                *reading.lock().unwrap() = (5000, "zone-b".into());
                Ok(())
            })
        },
        Arc::new(|| Ok(())),
    );
    clock
        .start(
            Arc::downgrade(&demand),
            Duration::from_millis(10),
            Duration::ZERO,
        )
        .unwrap();
    demand.wait_until(Duration::from_millis(500), |_, _| {
        calls.load(Ordering::SeqCst) > 0
    });
    demand.stop();
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "the epoch before admission must survive readiness"
    );
}

#[test]
fn a_cached_imminent_term_bypasses_the_initial_inventory_delay() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("clock.json");
    let due = now() + 100;
    let doc=ClockDocument::parse(json!({"schema":"codevalanche.automation-clock@1","capturedAtMs":now(),"timeZone":"UTC","scheduledAutomations":1,"pendingWakes":0,"deadlines":[{"id":"due","kind":"schedule","dueAtMs":due}]})).unwrap();
    ClockStore::new(path.clone()).replace(&doc).unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let clock = NativeAutomationClock::new(ClockStore::new(path), {
        let calls = calls.clone();
        Arc::new(move || {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(empty())
        })
    });
    let demand = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_secs(60),
            wait_timeout: Duration::from_secs(1),
        },
        true,
        Arc::new(|| Ok(())),
        Arc::new(|| Ok(())),
    );
    clock
        .start(
            Arc::downgrade(&demand),
            Duration::from_millis(10),
            Duration::from_secs(15),
        )
        .unwrap();
    demand.wait_until(Duration::from_millis(500), |_, _| {
        calls.load(Ordering::SeqCst) > 0
    });
    demand.stop();
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "a persisted imminent deadline cannot wait for the bootstrap inventory grace"
    );
}

#[test]
fn a_failing_reconcile_backs_off_and_never_wakes_a_sleeping_node() {
    let delays: Vec<u64> = [1, 2, 3, 6, 7, u32::MAX]
        .map(|failures| retry_delay(failures).as_secs())
        .into();
    assert_eq!(delays, [5, 10, 20, 160, 300, 300]);
    let root = tempfile::tempdir().unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let wakes = Arc::new(AtomicUsize::new(0));
    let (sent, events) = mpsc::channel();
    let clock = NativeAutomationClock::new(ClockStore::new(root.path().join("clock.json")), {
        let attempts = attempts.clone();
        let sent = sent.clone();
        Arc::new(move || {
            attempts.fetch_add(1, Ordering::SeqCst);
            let _ = sent.send("call");
            Err("automation_clock_response_unknown".into())
        })
    });
    let demand = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_millis(50),
            wait_timeout: Duration::from_secs(1),
        },
        true,
        {
            let wakes = wakes.clone();
            Arc::new(move || {
                wakes.fetch_add(1, Ordering::SeqCst);
                let _ = sent.send("wake");
                Ok(())
            })
        },
        Arc::new(|| Ok(())),
    );
    demand.set_observer(Arc::new(|| IdleObservation::Idle));
    clock
        .start(
            Arc::downgrade(&demand),
            Duration::from_millis(10),
            Duration::ZERO,
        )
        .unwrap();
    assert!(demand.wait_until(Duration::from_secs(2), |_, active| {
        attempts.load(Ordering::SeqCst) == 1 && active == 0
    }));
    assert_eq!(events.try_iter().collect::<Vec<_>>(), ["call"]);
    // The idle threshold is 50 ms: ask as of 60 ms from now instead of waiting.
    assert_eq!(
        demand.try_sleep(Instant::now() + Duration::from_millis(60)),
        Ok(true)
    );
    // The 5 s retry is due inside this window; it must not take Node back out
    // of sleep, so neither a wake nor a reconcile may arrive.
    let quiet = quiet_for(&events, Duration::from_millis(5600));
    let phase = demand.phase();
    demand.stop();
    assert!(quiet, "the retry ran while Node slept");
    assert_eq!(phase, DemandPhase::Dormant);
    assert_eq!(
        wakes.load(Ordering::SeqCst),
        0,
        "a failing reconcile woke Node"
    );
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}
