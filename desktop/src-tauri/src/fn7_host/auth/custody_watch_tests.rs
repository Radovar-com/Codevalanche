use super::*;

fn tick(at: &AtomicU64, ms: u64) {
    at.store((ms as f64).to_bits(), Ordering::SeqCst);
}

fn fixture(answers: &[u16]) -> (Arc<SupabaseCustody>, Arc<Scripted>, Arc<AtomicU64>, String) {
    let at = Arc::new(AtomicU64::new(0));
    let service = Arc::new(Scripted::default());
    for code in std::iter::once(&200u16).chain(answers) {
        let body = if *code == 200 {
            confirmed_user("s")
        } else {
            json!({"code":"unavailable"})
        };
        service
            .answers
            .lock()
            .unwrap()
            .push_back(json!({"status":code,"body":body.to_string()}));
    }
    let store = SupabaseCustody::new(v1(), service.clone(), fixed_clock(&at), inline());
    store.remember_tokens(Some("id"), Some("access"), &json!(36000));
    let key = store.admit_identity("id", "s").unwrap().reference;
    (store, service, at, key)
}

#[test]
fn first_read_after_three_hours_waits_for_the_service_and_writes_no_data_on_refusal() {
    let (store, service, at, key) = fixture(&[401, 403]);
    tick(&at, 10_800_000);
    let mut out = Vec::new();
    if store.verify(Some(&key), "s").is_ok() {
        out.extend_from_slice(b"private");
    }
    assert!(out.is_empty());
    assert_eq!(service.requests.lock().unwrap().len(), 2);
    assert!(store.present(&key, "s"));
    tick(&at, 10_814_999);
    assert!(store.verify(Some(&key), "s").is_err());
    assert_eq!(service.requests.lock().unwrap().len(), 2);
    tick(&at, 10_815_000);
    assert!(store.verify(Some(&key), "s").is_err());
    assert!(!store.present(&key, "s"));
}

#[test]
fn one_hundred_readers_wait_for_the_same_renewed_answer() {
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(0));
    // Admission checks elapsed time under the custody lock, before joining
    // the flight. Observe each reader there while the service is still held.
    let (entered, arrivals) = std::sync::mpsc::channel();
    let clock = fixed_clock(&at);
    let elapsed = Arc::new(move || {
        let now = clock();
        if now > 0.0 {
            let _ = entered.send(std::thread::current().id());
        }
        now
    });
    let store = SupabaseCustody::with_clocks(v1(), gate.clone(), fixed_clock(&at), elapsed, inline());
    gate.release();
    store.remember_tokens(Some("id"), Some("access"), &Value::Null);
    let key = store.admit_identity("id", "s").unwrap().reference;
    *gate.open.lock().unwrap() = false;
    gate.calls.store(0, Ordering::SeqCst);
    tick(&at, 15_000);
    let mut updated = confirmed_user("s");
    updated["display_name"] = json!("next");
    *gate.answer.lock().unwrap() = updated.clone();
    let barrier = Arc::new(std::sync::Barrier::new(101));
    let readers = (0..100)
        .map(|_| {
            let (store, key, barrier) = (store.clone(), key.clone(), barrier.clone());
            std::thread::spawn(move || {
                barrier.wait();
                store.verify(Some(&key), "s")
            })
        })
        .collect::<Vec<_>>();
    barrier.wait();
    let mut missing: std::collections::HashSet<_> = readers.iter().map(|r| r.thread().id()).collect();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !missing.is_empty() {
        let Ok(id) = arrivals.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) else { break };
        missing.remove(&id);
    }
    // Acquiring the same lock fences the last reader's join.
    let present = store.present(&key, "s");
    let joined = store.traffic.snapshot()["request"]["joined"].clone();
    gate.release();
    let replies: Vec<_> = readers.into_iter().map(|r| r.join().unwrap()).collect();
    assert!(missing.is_empty(), "not every reader reached admission");
    assert!(present);
    assert_eq!(joined, 99);
    assert_eq!(store.traffic.snapshot()["request"]["joined"], 99);
    assert_eq!(gate.calls.load(Ordering::SeqCst), 1);
    assert!(replies.iter().all(|r| r.as_ref().ok() == Some(&updated)));
}

#[test]
fn logout_during_a_slow_read_is_local_and_the_reply_cannot_reopen_it() {
    struct ObservedGate {
        gate: Arc<Gate>,
        entered: std::sync::mpsc::Sender<()>,
    }
    impl AccountService for ObservedGate {
        fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
            if !*self.gate.open.lock().unwrap() {
                self.entered.send(()).map_err(|_| ())?;
            }
            self.gate.send(request)
        }
    }
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(0));
    let (entered, checking) = std::sync::mpsc::channel();
    let service = Arc::new(ObservedGate { gate: gate.clone(), entered });
    let store = SupabaseCustody::new(v1(), service, fixed_clock(&at), inline());
    gate.release();
    store.remember_tokens(Some("id"), Some("access"), &Value::Null);
    let key = store.admit_identity("id", "s").unwrap().reference;
    *gate.open.lock().unwrap() = false;
    tick(&at, 16_000);
    let read = {
        let (store, key) = (store.clone(), key.clone());
        std::thread::spawn(move || store.verify(Some(&key), "s"))
    };
    let started = checking.recv_timeout(Duration::from_secs(3));
    store.forget(&key);
    assert!(!store.present(&key, "s"));
    gate.release();
    started.expect("verification never reached the service");
    assert!(read.join().unwrap().is_err());
    assert!(!store.present(&key, "s"));
}

use super::super::custody::{self, IDLE_RECHECK, RECHECK_WINDOW_MS};

#[test]
fn the_watch_rechecks_a_silent_run_and_repeats_a_first_refusal_even_when_idle() {
    for active in [true, false] {
        let (store, service, at, key) = fixture(&[401, 403]);
        let period = if active {
            (RECHECK_WINDOW_MS - custody::RENEWAL_LEAD_MS) as u64
        } else {
            IDLE_RECHECK.as_millis() as u64
        };
        let end = period + RECHECK_WINDOW_MS as u64;
        for ms in (0..=end).step_by(250) {
            tick(&at, ms);
            store.watch(&key, "s", || active && ms <= period);
            assert_eq!(store.present(&key, "s"), ms < end);
            let expected = 1 + usize::from(ms >= period) + usize::from(ms >= end);
            assert_eq!(service.requests.lock().unwrap().len(), expected);
            if ms >= period {
                assert!(!store.ready_for_delivery(&key, "s"));
            }
        }
        println!("silent_active={active} first_refusal_ms={period} signed_out_ms={end}");
        assert_eq!(store.traffic.snapshot()["watch"]["refused"], 2);
    }
}

#[test]
fn transport_loss_does_not_log_out_and_a_requested_pause_gates_an_idle_app() {
    for status in [429, 500, 503] {
        let (store, service, at, key) = fixture(&[status, 200]);
        service.answers.lock().unwrap()[0]["retryAfter"] = json!("120");
        tick(&at, 16_000);
        assert!(store.verify(Some(&key), "s").is_ok());
        tick(&at, 135_999);
        for _ in 0..100 {
            store.watch(&key, "s", || false);
            assert_eq!(
                custody::with_background(|| store.verify(Some(&key), "s")),
                Err(custody::DEFERRED)
            );
        }
        assert_eq!(service.requests.lock().unwrap().len(), 2);
        tick(&at, 136_000);
        store.watch(&key, "s", || false);
        assert_eq!(service.requests.lock().unwrap().len(), 3);
        assert!(store.ready_for_delivery(&key, "s"));
    }
}

#[test]
fn offline_retains_the_last_confirmation_and_an_idle_watch_retries_with_growing_delays() {
    let (store, service, at, key) = fixture(&[]);
    let mut last_attempt = 0;
    let mut intervals = Vec::new();
    let mut attempts = 1;
    tick(&at, RECHECK_WINDOW_MS as u64);
    assert!(store.verify(Some(&key), "s").is_ok());
    for ms in (RECHECK_WINDOW_MS as u64..=150_000).step_by(250) {
        tick(&at, ms);
        store.watch(&key, "s", || false);
        let next = service.requests.lock().unwrap().len();
        if next > attempts {
            intervals.push(ms - last_attempt);
            last_attempt = ms;
            attempts = next;
        }
    }
    assert!(intervals.len() >= 4);
    assert!(intervals[2] > intervals[1] && intervals[3] > intervals[2]);
    assert!(store.present(&key, "s"));
    service
        .answers
        .lock()
        .unwrap()
        .push_back(json!({"status":200,"body":confirmed_user("s").to_string()}));
    for _ in 0..3 {
        assert!(custody::with_reconnect(|| store.verify(Some(&key), "s")).is_ok());
    }
    assert_eq!(service.requests.lock().unwrap().len(), attempts + 1);
}

/// Growing delays are for an idle app. While data is being read, a session
/// withdrawn during a long outage is found as soon as it always was.
#[test]
fn use_after_a_long_outage_finds_a_withdrawn_session_within_the_window() {
    for watched in [true, false] {
        let (store, service, at, key) = fixture(&[]);
        let step = |ms: u64| {
            tick(&at, ms);
            if watched {
                store.watch(&key, "s", || true);
            } else {
                let _ = store.verify(Some(&key), "s");
            }
        };
        let back = 900_000;
        for ms in (0..=back).step_by(250) {
            step(ms);
            assert!(store.ready_for_delivery(&key, "s"), "an outage is not a refusal");
        }
        let answers = [401, 403].map(|code| json!({"status":code,"body":"{\"code\":\"session_revoked\"}"}));
        service.answers.lock().unwrap().extend(answers);
        let mut refused = None;
        let mut closed = None;
        for ms in (back + 250..=back + 60_000).step_by(250) {
            step(ms);
            if refused.is_none() && !store.ready_for_delivery(&key, "s") {
                refused = Some(ms - back);
            }
            if closed.is_none() && !store.present(&key, "s") {
                closed = Some(ms - back);
            }
        }
        let window = RECHECK_WINDOW_MS as u64;
        assert!(refused.is_some_and(|ms| ms <= window), "{watched}: {refused:?}");
        assert!(closed.is_some_and(|ms| ms <= 2 * window), "{watched}: {closed:?}");
    }
}

/// A check that travels during an outage must not hold the readers the last
/// confirmation still serves.
#[test]
fn an_outage_retry_does_not_hold_the_reader_that_starts_it() {
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(0));
    let jobs = Arc::new(Mutex::new(Vec::<Box<dyn FnOnce() + Send>>::new()));
    let pending = jobs.clone();
    let (store, key) = admitted(&gate, &at, Arc::new(move |job| pending.lock().unwrap().push(job)));
    tick(&at, 20_000);
    store.watch(&key, "s", || true);
    // Dropped unrun: settles as an account service that did not answer.
    drop(jobs.lock().unwrap().pop().unwrap());
    tick(&at, 20_000 + RECHECK_WINDOW_MS as u64 + 4_000);
    assert!(store.verify(Some(&key), "s").is_ok());
}

/// The service may ask for a pause, never for more than an idle app takes.
#[test]
fn a_service_cannot_postpone_the_next_check_beyond_the_idle_interval() {
    let (store, service, at, key) = fixture(&[429, 401, 403]);
    service.answers.lock().unwrap()[0]["retryAfter"] = json!("86400");
    let window = RECHECK_WINDOW_MS as u64;
    let idle = IDLE_RECHECK.as_millis() as u64;
    tick(&at, window);
    assert!(store.verify(Some(&key), "s").is_ok());
    tick(&at, window + idle - 1);
    store.watch(&key, "s", || false);
    assert_eq!(service.requests.lock().unwrap().len(), 2);
    tick(&at, window + idle);
    store.watch(&key, "s", || false);
    assert!(!store.ready_for_delivery(&key, "s"));
    tick(&at, 2 * window + idle);
    store.watch(&key, "s", || false);
    assert!(!store.present(&key, "s"));
}

/// Only an idle app takes the pause the service asks for. Work in progress
/// asks again after one window, also when a resume fell inside the pause.
#[test]
fn a_requested_pause_does_not_postpone_the_check_of_work_in_progress() {
    let window = RECHECK_WINDOW_MS as u64;
    for status in [429, 500, 503] {
        for resumed in [false, true] {
            for watched in [true, false] {
                let (store, service, at, key) = fixture(&[status, 401, 403]);
                service.answers.lock().unwrap()[0]["retryAfter"] = json!("86400");
                let step = |ms: u64| {
                    tick(&at, ms);
                    if watched {
                        store.watch(&key, "s", || true);
                    } else {
                        let _ = store.verify(Some(&key), "s");
                    }
                };
                tick(&at, window);
                assert!(store.verify(Some(&key), "s").is_ok());
                if resumed {
                    store.invalidate_confirmations();
                }
                step(2 * window - 1);
                assert_eq!(service.requests.lock().unwrap().len(), 2, "never sooner than a window");
                step(2 * window);
                assert_eq!(service.requests.lock().unwrap().len(), 3, "{status} {resumed} {watched}");
                assert!(!store.ready_for_delivery(&key, "s"));
                step(3 * window);
                assert!(!store.present(&key, "s"));
            }
        }
    }
}

/// An outage after a first refusal must not reopen the data it closed.
#[test]
fn an_outage_after_a_first_refusal_keeps_the_data_closed() {
    let (store, _, at, key) = fixture(&[401, 503, 503]);
    for ms in [15_000, 30_000, 45_000, 400_000] {
        tick(&at, ms);
        assert!(store.verify(Some(&key), "s").is_err());
        assert!(!store.ready_for_delivery(&key, "s"));
    }
}

#[test]
fn suspend_requires_a_new_answer_and_expiry_remains_a_ceiling() {
    let (store, service, at, key) = fixture(&[200]);
    tick(&at, 200);
    store.invalidate_confirmations();
    assert!(!store.ready_for_delivery(&key, "s"));
    assert_eq!(
        custody::with_background(|| store.verify(Some(&key), "s")),
        Err(custody::DEFERRED)
    );
    assert_eq!(service.requests.lock().unwrap().len(), 1);
    assert!(store.verify(Some(&key), "s").is_ok());
    assert_eq!(service.requests.lock().unwrap().len(), 2);
    store.invalidate_confirmations();
    tick(&at, 36_000_000);
    assert_eq!(store.verify(Some(&key), "s"), Err(codes::SESSION_EXPIRED));
    assert_eq!(service.requests.lock().unwrap().len(), 2);
}

#[test]
fn a_wall_clock_adjustment_never_extends_a_confirmation() {
    let wall = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let steady = Arc::new(AtomicU64::new(0));
    let gate = Gate::new(confirmed_user("s"));
    gate.release();
    let store = SupabaseCustody::with_clocks(
        v1(),
        gate.clone(),
        fixed_clock(&wall),
        fixed_clock(&steady),
        inline(),
    );
    store.remember_tokens(Some("id"), Some("access"), &json!(3600));
    let key = store.admit_identity("id", "s").unwrap().reference;
    tick(&steady, 15_000);
    assert!(!store.ready_for_delivery(&key, "s"));
    assert!(store.verify(Some(&key), "s").is_ok());
    tick(&wall, 999_000);
    assert!(!store.ready_for_delivery(&key, "s"));
    assert!(store.verify(Some(&key), "s").is_ok());
    assert_eq!(gate.calls.load(Ordering::SeqCst), 3);
}

#[test]
fn the_same_reference_in_a_new_cookie_generation_requires_new_confirmation() {
    let (store, service, _, key) = fixture(&[200]);
    let first = uuid::Uuid::new_v4();
    store.bind_cookie(&key, "s", first);
    assert!(store.verify(Some(&key), "s").is_ok());
    store.bind_cookie(&key, "s", first);
    assert!(store.ready_for_delivery(&key, "s"));
    assert_eq!(service.requests.lock().unwrap().len(), 1);
    store.bind_cookie(&key, "s", uuid::Uuid::new_v4());
    assert!(!store.ready_for_delivery(&key, "s"));
    assert!(store.verify(Some(&key), "s").is_ok());
    assert_eq!(service.requests.lock().unwrap().len(), 2);
}

#[test]
fn resume_discards_an_in_flight_confirmation_and_rechecks_before_use() {
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(0));
    let jobs = Arc::new(Mutex::new(Vec::new()));
    let pending = jobs.clone();
    let (store, key) = admitted(
        &gate,
        &at,
        Arc::new(move |job| pending.lock().unwrap().push(job)),
    );
    tick(&at, 20_000);
    store.watch(&key, "s", || true);
    store.invalidate_confirmations();
    gate.release();
    jobs.lock().unwrap().pop().unwrap()();
    assert!(!store.ready_for_delivery(&key, "s"));
    assert!(store.verify(Some(&key), "s").is_ok());
    assert_eq!(gate.calls.load(Ordering::SeqCst), 2);
}

#[test]
fn reconnect_does_not_confirm_from_an_earlier_flight() {
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(0));
    let jobs = Arc::new(Mutex::new(Vec::new()));
    let pending = jobs.clone();
    let (store, key) = admitted(&gate, &at, Arc::new(move |job| pending.lock().unwrap().push(job)));
    tick(&at, 20_000);
    store.watch(&key, "s", || true);
    assert_eq!(
        custody::with_reconnect(|| store.verify_without_waiting(Some(&key), "s")),
        Err(custody::UNCONFIRMED)
    );
    gate.release();
    jobs.lock().unwrap().pop().unwrap()();
    assert!(!store.ready_for_delivery(&key, "s"));
    assert!(custody::with_reconnect(|| store.verify(Some(&key), "s")).is_ok());
    assert_eq!(gate.calls.load(Ordering::SeqCst), 2);
}

#[test]
fn resume_during_a_limited_check_still_honors_the_retry_deadline_when_idle() {
    let at = Arc::new(AtomicU64::new(0));
    let jobs = Arc::new(Mutex::new(Vec::new()));
    let pending = jobs.clone();
    let service = Arc::new(Scripted::default());
    let ok = json!({"status":200,"body":confirmed_user("s").to_string()});
    service.answers.lock().unwrap().extend([
        ok.clone(),
        json!({"status":429,"body":"{}","retryAfter":"120"}),
        ok,
    ]);
    let store = SupabaseCustody::new(
        v1(),
        service.clone(),
        fixed_clock(&at),
        Arc::new(move |job| pending.lock().unwrap().push(job)),
    );
    store.remember_tokens(Some("id"), Some("access"), &json!(36000));
    let key = store.admit_identity("id", "s").unwrap().reference;
    tick(&at, 16_000);
    store.watch(&key, "s", || true);
    store.invalidate_confirmations();
    jobs.lock().unwrap().pop().unwrap()();
    tick(&at, 30_999);
    store.watch(&key, "s", || true);
    assert!(jobs.lock().unwrap().is_empty(), "work waits out one window");
    tick(&at, 135_999);
    store.invalidate_confirmations();
    store.watch(&key, "s", || false);
    assert!(jobs.lock().unwrap().is_empty());
    assert_eq!(service.requests.lock().unwrap().len(), 2);
    tick(&at, 136_000);
    store.watch(&key, "s", || false);
    jobs.lock().unwrap().pop().unwrap()();
    assert_eq!(service.requests.lock().unwrap().len(), 3);
    assert!(store.ready_for_delivery(&key, "s"));
}

/// A check that starts only once the window has closed holds every reader, and
/// a streaming answer with them, for the whole trip to the service.
#[test]
fn working_sessions_renew_before_the_window_closes_and_hold_no_reader() {
    type Job = Box<dyn FnOnce() + Send>;
    let at = Arc::new(AtomicU64::new(0));
    let service = Arc::new(Scripted::default());
    for _ in 0..2 {
        service
            .answers
            .lock()
            .unwrap()
            .push_back(json!({"status":200,"body":confirmed_user("s").to_string()}));
    }
    let jobs = Arc::new(Mutex::new(Vec::<Job>::new()));
    let queue = jobs.clone();
    let store = SupabaseCustody::new(
        v1(),
        service.clone(),
        fixed_clock(&at),
        Arc::new(move |job| queue.lock().unwrap().push(job)),
    );
    store.remember_tokens(Some("id"), Some("access"), &json!(36000));
    let key = store.admit_identity("id", "s").unwrap().reference;

    let early = (RECHECK_WINDOW_MS - custody::RENEWAL_LEAD_MS) as u64;
    tick(&at, early - 1);
    store.watch(&key, "s", || true);
    tick(&at, early);
    store.watch(&key, "s", || false);
    assert!(jobs.lock().unwrap().is_empty(), "too early, or nothing is working");
    store.watch(&key, "s", || true);
    store.watch(&key, "s", || true);
    assert_eq!(jobs.lock().unwrap().len(), 1, "one shared check");

    // The renewal is still travelling: the confirmation in hand serves readers.
    tick(&at, RECHECK_WINDOW_MS as u64 - 1);
    assert!(store.ready_for_delivery(&key, "s"));
    assert!(store.verify(Some(&key), "s").is_ok());
    assert_eq!(service.requests.lock().unwrap().len(), 1);
    // The renewal does not stretch the confirmation it replaces.
    tick(&at, RECHECK_WINDOW_MS as u64);
    assert!(!store.ready_for_delivery(&key, "s"));

    let job = jobs.lock().unwrap().pop().unwrap();
    job();
    assert!(store.ready_for_delivery(&key, "s"));
    assert_eq!(service.requests.lock().unwrap().len(), 2);
}
