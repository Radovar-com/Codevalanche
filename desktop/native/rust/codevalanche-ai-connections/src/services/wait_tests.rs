use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Event {
    Waiting,
    Returned,
}

// Only use a test-owned mutex. The unwind must cross the guard to poison it.
pub(super) fn poison<T>(mutex: &Mutex<T>, message: &'static str) {
    assert!(!mutex.is_poisoned());
    let _ = std::panic::catch_unwind(|| {
        if let Ok(_guard) = mutex.lock() {
            panic!("{message}");
        }
    });
    assert!(mutex.is_poisoned());
}

struct NoSecrets;
impl crate::SecretCustody for NoSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        unreachable!()
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        unreachable!()
    }
}

fn observe(case: &'static str, ttl_ms: i64) -> (Duration, Value) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(
        dir.path().into(),
        BTreeMap::new(),
        1_800_000_000_000,
        Arc::new(crate::transport::NativeTransport::new().unwrap()),
        Arc::new(NoSecrets),
    )
    .unwrap();
    // Keep poison injection local even if a regression unwinds in purge.
    let service = Services {
        shared: Arc::new(Shared {
            pending: Mutex::default(),
            epochs: Mutex::default(),
            results: Mutex::default(),
        }),
        authority: None,
        definitions: None,
        sign_in_ms: 600_000,
    };
    let (release, events) = std::sync::mpsc::channel();
    let pending = Arc::new(Pending {
        profile: ctx.user_data.clone(),
        connector: "fixture".into(),
        expires: ctx.now_ms + ttl_ms,
        retired: AtomicBool::new(false),
        retirement: Mutex::new(String::new()),
        result: Mutex::new(None),
        changed: Condvar::new(),
        waiting: Mutex::new(Some(release.clone())),
    });
    if case == "poisoned" {
        pending.failed("fixture", ctx.now_ms);
        poison(&pending.result, "simulate a previous reader unwinding");
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    service
        .shared
        .pending
        .lock()
        .unwrap()
        .insert(id.clone(), pending.clone());
    let request = Request::new(
        "POST",
        "/api/codevalanche-desktop/connectors",
        json!({"action":"wait","pendingId":id}),
    );
    let gone = Arc::new(AtomicBool::new(case == "already_closed"));
    let (elapsed, response) = std::thread::scope(|s| {
        let signal = gone.clone();
        let observer = pending.clone();
        s.spawn(move || {
            let deadline = Instant::now() + Duration::from_millis(1100);
            let expect = |event| {
                let seen = events.recv_timeout(deadline.saturating_duration_since(Instant::now()));
                if seen != Ok(event) {
                    // Rescue a broken implementation without waiting out a full long poll.
                    observer.failed("test_watchdog", 0);
                }
                assert_eq!(seen, Ok(event), "{case}");
            };
            if !matches!(case, "already_closed" | "poisoned") {
                expect(Event::Waiting);
            }
            // Waiting is sent under result. Take that same lock (finish does so
            // itself) to order the event after wait_timeout releases it.
            match case {
                "close" | "spurious" => {
                    let _guard = observer.locked_result();
                    assert_eq!(events.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty));
                    if case == "close" {
                        signal.store(true, Ordering::Release);
                    } else {
                        observer.changed.notify_all();
                    }
                }
                "ready" => observer.finish(json!({"state":"connected"}), 0),
                _ => {}
            }
            expect(Event::Returned);
        });
        let start = Instant::now();
        let response = service
            .handle_for_client(&ctx, &request, Some(gone))
            .unwrap();
        let elapsed = start.elapsed();
        let _ = release.send(Event::Returned);
        (elapsed, response)
    });
    service.shared.pending.lock().unwrap().remove(&id);
    eprintln!("{case}: {} ms", elapsed.as_millis());
    assert_eq!(response.status, 200);
    assert!(!pending.retired.load(Ordering::Acquire));
    (elapsed, serde_json::from_slice(&response.body).unwrap())
}

#[test]
fn disconnected_reader_releases_wait_without_retiring_shared_session() {
    let (duration, response) = observe("close", 600_000);
    assert!(duration < Duration::from_millis(850));
    assert_eq!(response["state"], "pending");
}

#[test]
fn reader_already_gone_returns_the_same_reply_without_waiting() {
    let (duration, response) = observe("already_closed", 600_000);
    assert!(duration < Duration::from_millis(850));
    assert_eq!(response["state"], "pending");
}

#[test]
fn short_session_limits_the_last_wait() {
    let (duration, response) = observe("expire", 150);
    assert!((Duration::from_millis(145)..Duration::from_millis(850)).contains(&duration));
    assert_eq!(response["state"], "pending");
}

#[test]
fn wake_without_a_result_does_not_trigger_an_extra_poll() {
    let (duration, response) = observe("spurious", 200);
    assert!((Duration::from_millis(195)..Duration::from_millis(850)).contains(&duration));
    assert_eq!(response["state"], "pending");
}

#[test]
fn completion_still_wakes_immediately() {
    let (duration, response) = observe("ready", 600_000);
    assert!(duration < Duration::from_millis(850));
    assert_eq!(response["state"], "connected");
}

#[test]
fn poisoned_result_preserves_the_completed_reply_for_every_reader() {
    let pending = Pending {
        profile: PathBuf::new(),
        connector: "fixture".into(),
        expires: 10,
        retired: AtomicBool::new(false),
        retirement: Mutex::new(String::new()),
        result: Mutex::new(Some((json!({"state":"failed"}), 1))),
        changed: Condvar::new(),
        waiting: Mutex::default(),
    };
    poison(&pending.result, "simulate a reader unwinding");
    assert_eq!(pending.wait(1, None)["state"], "failed");
    pending.finish(json!({"state":"connected"}), 2);
    assert_eq!(pending.wait(3, None)["state"], "failed");
}

#[test]
fn poisoned_result_survives_purge_before_the_wait_route() {
    let (_, reply) = observe("poisoned", 600_000);
    assert_eq!(reply["state"], "failed");
    assert_eq!(reply["error"], "fixture");
}
