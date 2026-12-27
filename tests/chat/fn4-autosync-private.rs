use super::*;
use std::sync::atomic::AtomicUsize;
#[test]
fn one_flight_has_one_trailing_and_disable_allows_flight_to_finish() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let roots = SourceRoots {
        claude: dir.path().join("claude"),
        codex: dir.path().join("codex"),
        cursor_user: dir.path().join("cursor"),
        temporary: dir.path().join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    let count = Arc::new(AtomicUsize::new(0));
    let gate = Arc::new(AtomicBool::new(false));
    let completed = Arc::new(AtomicUsize::new(0));
    let c = count.clone();
    let g = gate.clone();
    let done = completed.clone();
    let service = Autosync::new(
        roots,
        Arc::new(move |_| {
            c.fetch_add(1, Ordering::AcqRel);
            while !g.load(Ordering::Acquire) {
                thread::sleep(Duration::from_millis(1));
            }
            done.fetch_add(1, Ordering::AcqRel);
        }),
    );
    service.start(false);
    service.launch("codex");
    let deadline = Instant::now() + Duration::from_secs(2);
    while count.load(Ordering::Acquire) == 0 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(1));
    }
    for _ in 0..10 {
        service.launch("codex");
    }
    gate.store(true, Ordering::Release);
    let deadline = Instant::now() + Duration::from_secs(2);
    while completed.load(Ordering::Acquire) < 2 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(count.load(Ordering::Acquire), 2);
    service.stop();
    assert!(!service.health().running);
    assert!(service.watched_paths().is_empty());
}
#[test]
fn failed_watch_rearms_once_and_stale_callback_cannot_retire_replacement() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let codex = dir.path().join("codex");
    std::fs::create_dir_all(&codex).unwrap();
    let roots = SourceRoots {
        claude: dir.path().join("claude"),
        codex: codex.clone(),
        cursor_user: dir.path().join("cursor"),
        temporary: dir.path().join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    let service = Autosync::new(roots, Arc::new(|_| {}));
    service.start(false);
    let generation = service.inner.state.lock().unwrap().watchers[&codex].generation;
    service.fail(&codex, generation);
    assert_eq!(service.health().failed_path_count, 1);
    assert!(service.health().retry_scheduled);
    service.inner.state.lock().unwrap().retry_at = Some(Instant::now());
    service.tick();
    assert_eq!(service.health().watched_path_count, 1);
    assert_eq!(service.health().failed_path_count, 0);
    service.fail(&codex, generation);
    assert_eq!(service.health().watched_path_count, 1);
    assert!(service
        .inner
        .state
        .lock()
        .unwrap()
        .timers
        .contains_key("codex"));
    service.stop();
}
#[test]
fn disable_during_flight_finishes_current_and_drops_trailing() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let roots = SourceRoots {
        claude: dir.path().join("claude"),
        codex: dir.path().join("codex"),
        cursor_user: dir.path().join("cursor"),
        temporary: dir.path().join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    let start = Arc::new(AtomicBool::new(false));
    let finish = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicUsize::new(0));
    let (a, b, c) = (start.clone(), finish.clone(), done.clone());
    let service = Autosync::new(
        roots,
        Arc::new(move |_| {
            a.store(true, Ordering::Release);
            while !b.load(Ordering::Acquire) {
                thread::sleep(Duration::from_millis(1));
            }
            c.fetch_add(1, Ordering::AcqRel);
        }),
    );
    service.start(false);
    service.launch("codex");
    let deadline = Instant::now() + Duration::from_secs(2);
    while !start.load(Ordering::Acquire) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(1));
    }
    assert!(start.load(Ordering::Acquire));
    service.launch("codex");
    service.stop();
    finish.store(true, Ordering::Release);
    let deadline = Instant::now() + Duration::from_secs(2);
    while done.load(Ordering::Acquire) == 0 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(done.load(Ordering::Acquire), 1);
    assert!(!service.health().running);
}
#[test]
fn boot_waits_for_floor_and_interactivity_or_ceiling_once() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let roots = SourceRoots {
        claude: dir.path().join("claude"),
        codex: dir.path().join("codex"),
        cursor_user: dir.path().join("cursor"),
        temporary: dir.path().join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    for (interactive, minimum) in [
        (true, Duration::from_millis(20)),
        (false, Duration::from_millis(70)),
    ] {
        let service = Autosync::new(roots.clone(), Arc::new(|_| {}));
        let completed = Arc::new(Mutex::new(None));
        let callback = completed.clone();
        let start = Instant::now();
        assert!(service.schedule_at_boot_with_timing(
            Arc::new(AtomicBool::new(interactive)),
            Arc::new(move |_| {
                *callback.lock().unwrap() = Some(Instant::now());
            }),
            Duration::from_millis(20),
            Duration::from_millis(70)
        ));
        assert!(!service.schedule_at_boot_with_timing(
            Arc::new(AtomicBool::new(true)),
            Arc::new(|_| panic!("duplicate boot")),
            Duration::ZERO,
            Duration::ZERO
        ));
        thread::sleep(Duration::from_millis(5));
        assert!(completed.lock().unwrap().is_none());
        let deadline = Instant::now() + Duration::from_secs(2);
        while completed.lock().unwrap().is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(1));
        }
        assert!(completed.lock().unwrap().unwrap().duration_since(start) >= minimum);
        assert!(!service.health().running);
    }
}
fn boot_fixture() -> (tempfile::TempDir, SourceRoots) {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let roots = SourceRoots {
        claude: dir.path().join("claude"),
        codex: dir.path().join("codex"),
        cursor_user: dir.path().join("cursor"),
        temporary: dir.path().join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    (dir, roots)
}
#[test]
fn stop_before_floor_cancels_boot_even_when_not_running() {
    let (_dir, roots) = boot_fixture();
    for interactive in [true, false] {
        let runtime = Autosync::new(roots.clone(), Arc::new(|_| {}));
        let callback_runtime = runtime.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let invoked = calls.clone();
        assert!(runtime.schedule_at_boot_with_timing(
            Arc::new(AtomicBool::new(interactive)),
            Arc::new(move |epoch| {
                invoked.fetch_add(1, Ordering::AcqRel);
                callback_runtime.start_if_current(false, &epoch);
            }),
            Duration::from_millis(20),
            Duration::from_millis(70),
        ));
        runtime.stop();
        thread::sleep(Duration::from_millis(120));
        let restarted = runtime.health().running;
        runtime.stop();
        assert_eq!(
            calls.load(Ordering::Acquire),
            0,
            "retired boot callback ran after stop"
        );
        assert!(!restarted, "boot rearmed after stop");
    }
}
#[test]
fn stopped_boot_generation_allows_one_explicit_resume() {
    let (_dir, roots) = boot_fixture();
    let runtime = Autosync::new(roots, Arc::new(|_| {}));
    let old = Arc::new(AtomicUsize::new(0));
    let old_calls = old.clone();
    assert!(runtime.schedule_at_boot_with_timing(
        Arc::new(AtomicBool::new(false)),
        Arc::new(move |_| {
            old_calls.fetch_add(1, Ordering::AcqRel);
        }),
        Duration::from_millis(30),
        Duration::from_millis(80),
    ));
    runtime.stop();
    let fresh = Arc::new(AtomicUsize::new(0));
    let fresh_calls = fresh.clone();
    let fresh_runtime = runtime.clone();
    assert!(
        runtime.schedule_at_boot_with_timing(
            Arc::new(AtomicBool::new(true)),
            Arc::new(move |epoch| {
                fresh_runtime.start_if_current(false, &epoch);
                fresh_calls.fetch_add(1, Ordering::AcqRel);
            }),
            Duration::ZERO,
            Duration::ZERO,
        ),
        "an explicit new host must be able to schedule after stop"
    );
    thread::sleep(Duration::from_millis(120));
    assert_eq!(fresh.load(Ordering::Acquire), 1);
    assert_eq!(old.load(Ordering::Acquire), 0);
    assert!(
        runtime.health().running,
        "the new boot generation must admit its start"
    );
    assert!(!runtime.schedule_at_boot_with_timing(
        Arc::new(AtomicBool::new(true)),
        Arc::new(|_| panic!("duplicate resumed boot")),
        Duration::ZERO,
        Duration::ZERO,
    ));
    runtime.stop();
}
#[test]
fn stop_while_boot_ensure_waits_for_state_prevents_start_without_lock_inversion() {
    use crate::{imports::ImportService, Context, ProjectsContext};
    use std::sync::mpsc;

    let (dir, roots) = boot_fixture();
    let service = ImportService::new(
        Context::new(ProjectsContext {
            storage_root: dir.path().join("workspaces"),
            profile_dir: dir.path().join("profile"),
            home_dir: dir.path().join("home"),
            tenant_id: "tenant".into(),
            owner_id: "owner".into(),
            now: "2026-10-29T12:00:00.000Z".into(),
            authorization: None,
        }),
        roots,
    );
    let mut state = service.store.load();
    state.autosync.enabled = true;
    service.store.save(&state).unwrap();
    let runtime = service.runtime();
    let ensure_service = service.clone();
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let (done_tx, done_rx) = mpsc::sync_channel(1);
    service
        .store
        .transaction_optional(|_| {
            assert!(runtime.schedule_at_boot_with_timing(
                Arc::new(AtomicBool::new(true)),
                Arc::new(move |epoch| {
                    entered_tx.send(()).unwrap();
                    ensure_service.ensure_started_guarded(true, &epoch);
                    done_tx.send(()).unwrap();
                }),
                Duration::ZERO,
                Duration::ZERO,
            ));
            entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
            let stopping = runtime.clone();
            let (stopped_tx, stopped_rx) = mpsc::sync_channel(1);
            thread::spawn(move || {
                stopping.stop();
                stopped_tx.send(()).unwrap();
            });
            stopped_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("stop must not hold the lifecycle mutex while waiting on StateStore");
            assert!(!runtime.health().running);
            Ok(((), false))
        })
        .unwrap();
    done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let restarted = runtime.health().running;
    runtime.stop();
    assert!(
        !restarted,
        "a retired boot ensure won the start race after stop returned"
    );
    assert!(!service.ctx.projects.storage_root.exists());
}
#[test]
fn native_filesystem_events_resume_after_failed_watch_recovery() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let codex = dir.path().join("codex");
    std::fs::create_dir(&codex).unwrap();
    let roots = SourceRoots {
        claude: dir.path().join("claude"),
        codex: codex.clone(),
        cursor_user: dir.path().join("cursor"),
        temporary: dir.path().join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    let count = Arc::new(AtomicUsize::new(0));
    let calls = count.clone();
    let service = Autosync::new(
        roots,
        Arc::new(move |source| {
            assert_eq!(source, "codex");
            calls.fetch_add(1, Ordering::AcqRel);
        }),
    );
    service.start(false);
    for attempt in 0..2 {
        if attempt == 1 {
            let generation = service.inner.state.lock().unwrap().watchers[&codex].generation;
            service.fail(&codex, generation);
            service.inner.state.lock().unwrap().retry_at = Some(Instant::now());
            service.tick();
        }
        // Consume the re-arm catch-up before proving a new OS event arrives.
        service.inner.state.lock().unwrap().timers.clear();
        std::fs::write(codex.join(format!("rollout-{attempt}.jsonl")), b"{}\n").unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while !service
            .inner
            .state
            .lock()
            .unwrap()
            .timers
            .contains_key("codex")
            && Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(2));
        }
        assert!(
            service
                .inner
                .state
                .lock()
                .unwrap()
                .timers
                .contains_key("codex"),
            "native watcher did not deliver an edit after attempt {attempt}"
        );
        let before = count.load(Ordering::Acquire);
        service
            .inner
            .state
            .lock()
            .unwrap()
            .timers
            .insert("codex".into(), Instant::now());
        service.tick();
        let deadline = Instant::now() + Duration::from_secs(2);
        while count.load(Ordering::Acquire) == before && Instant::now() < deadline {
            // A second event of the same edit may arrive late and move the import three seconds on.
            if let Some(due) = service.inner.state.lock().unwrap().timers.get_mut("codex") {
                *due = Instant::now();
            }
            service.tick();
            thread::sleep(Duration::from_millis(1));
        }
        assert!(count.load(Ordering::Acquire) > before);
    }
    service.stop();
}
