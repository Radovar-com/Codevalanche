use super::super::custody::traffic::{self, Reason};
use super::*;

#[test]
fn aggregate_distinguishes_cache_join_and_wire_without_recording_the_request() {
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(0));
    let jobs = Arc::new(Mutex::new(Vec::new()));
    let queued = jobs.clone();
    let (custody, key) = admitted(
        &gate,
        &at,
        Arc::new(move |job| queued.lock().unwrap().push(job)),
    );
    let verify = || custody.verify_without_waiting(Some(&key), "s");
    traffic::during(Reason::Queue, verify).unwrap();
    at.store(18_000f64.to_bits(), Ordering::SeqCst);
    custody.drop_confirmation(&key);
    let _ = traffic::during(Reason::StreamWait, verify);
    let _ = traffic::during(Reason::Follow, verify);
    gate.release();
    jobs.lock().unwrap().pop().unwrap()();
    let totals = custody.traffic.snapshot();
    assert_eq!(totals["queue"]["cached"], 1);
    assert_eq!(totals["follow"]["joined"], 1);
    assert_eq!(totals["stream_wait"]["started"], 1);
    assert_eq!(totals["stream_wait"]["ok"], 1);
    assert_eq!(totals["admission"]["started"], 1);
    assert_eq!(gate.calls.load(Ordering::SeqCst), 1);
    assert!(!totals.to_string().contains(&key));
    assert!(!totals.to_string().contains("invalid/"));
}

#[test]
fn account_idle_eight_hour_budget() {
    for windows in [1, 3] {
        let gate = Gate::new(confirmed_user("s"));
        let at = Arc::new(AtomicU64::new(0));
        let custody = SupabaseCustody::new(v1(), gate.clone(), fixed_clock(&at), inline());
        gate.release();
        custody.remember_tokens(Some("id"), Some("access"), &json!(36000));
        let key = custody.admit_identity("id", "s").unwrap().reference;
        for ms in (250..=28_800_000).step_by(250) {
            at.store((ms as f64).to_bits(), Ordering::SeqCst);
            for _ in 0..windows {
                assert!(traffic::during(Reason::StreamWait, || custody.present(&key, "s")));
            }
            if ms % 5000 == 0 {
                assert!(traffic::during(Reason::Follow, || custody.present(&key, "s")));
            }
            if ms % 1000 == 0 {
                custody.watch(&key, "s", || false);
            }
            for (period, reason, times) in [
                (60_000, Reason::Quota, 4),
                (20_000, Reason::Draft, 2),
                (30_000, Reason::Power, 1),
                (60_000, Reason::Badge, 1),
                (60_000, Reason::Approvals, 1),
            ] {
                if ms % period == 0 {
                    for _ in 0..windows * times {
                        let _ = traffic::during(reason, || {
                            super::super::custody::with_background(|| {
                                custody.verify(Some(&key), "s")
                            })
                        });
                    }
                }
            }
        }
        let count = gate.calls.load(Ordering::SeqCst);
        println!(
            "windows={windows} calls={count} {}",
            custody.traffic.snapshot()
        );
        let totals = custody.traffic.snapshot();
        for reason in [
            "stream_wait",
            "follow",
            "queue",
            "quota",
            "draft",
            "power",
            "badge",
            "approvals",
        ] {
            assert_eq!(totals[reason]["started"], 0);
        }
        let checks = 28_800_000 / super::super::custody::IDLE_RECHECK.as_millis() as usize;
        assert_eq!(totals["watch"]["started"], checks);
        assert_eq!(count, 1 + checks);
        assert!(count <= 181);
    }
}
