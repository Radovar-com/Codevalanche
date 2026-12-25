//! A crashed holder's lock whose process number belongs to another running program now.
use super::*;

/// This very process has the number: it runs, and it did not write the record.
fn left_by_another_with_our_number(path: &Path, process: &str) {
    let json = format!(
        "{{\"pid\":{},\"startedMs\":0,\"label\":\"crashed\",\"heartbeatMs\":0,\"process\":\"{process}\"}}\n",
        std::process::id()
    );
    fs::write(path, json).expect("write lock fixture");
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn a_crashed_holder_s_lock_is_taken_back_though_a_stranger_has_its_number() {
    let scratch = Scratch::new("reused-number");
    let path = scratch.lock_path();
    left_by_another_with_our_number(&path, &"0".repeat(64));
    let error = acquire(&path, "early", 1, &limits_waiting(60)).expect_err("too young to judge");
    assert_eq!(error.code, FsErrorCode::LockBusy);
    let guard = acquire(&path, "next", 10_000_000, &limits_waiting(120)).expect("taken back");
    assert_eq!(guard.owner().label, "next");
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn a_running_holder_s_quiet_lock_is_never_taken_back() {
    let scratch = Scratch::new("own-number");
    let path = scratch.lock_path();
    left_by_another_with_our_number(&path, &crate::process_start::own_fingerprint().expect("own"));
    let error = acquire(&path, "thief", 10_000_000, &limits_waiting(120)).expect_err("it runs");
    assert_eq!(error.code, FsErrorCode::LockBusy);
}

#[test]
fn a_lock_says_which_process_holds_it_and_a_heartbeat_keeps_it() {
    let scratch = Scratch::new("names-process");
    let path = scratch.lock_path();
    let mut guard = acquire(&path, "holder", 1_000, &FsLimits::TINY).expect("acquire");
    guard.heartbeat(2_000).expect("heartbeat");
    let seen = probe(&path).expect("look").expect("there").record.expect("record");
    assert_eq!(seen.process, crate::process_start::own_fingerprint());
    assert_eq!(seen.heartbeat_ms, 2_000);
}

/// Another container has its own process numbers: there the holder's number is a stranger's, or
/// nobody's. The open file says that it runs.
#[cfg(target_os = "linux")]
#[test]
fn a_running_holder_whose_number_says_nothing_here_keeps_its_lock() {
    let scratch = Scratch::new("other-container");
    let path = scratch.lock_path();
    let held = acquire(&path, "holder", 0, &limits_waiting(60)).expect("acquire");
    left_by_another_with_our_number(&path, &"0".repeat(64));
    let error = acquire(&path, "thief", 10_000_000, &limits_waiting(60)).expect_err("it runs");
    assert_eq!(error.code, FsErrorCode::LockBusy);
    drop(held);
}

/// Several processes find the same dead lock at once: nobody moves the lock another has just taken.
#[cfg(unix)]
#[test]
fn one_waiter_takes_a_dead_lock_over() {
    let scratch = Scratch::new("one-waiter");
    for round in 0..300 {
        let path = scratch.dir.join(format!("dead-{round}.lock"));
        fs::write(&path, "{\"pid\":0,\"startedMs\":0,\"label\":\"dead\",\"heartbeatMs\":0}\n").expect("fixture");
        let (start, inside) = (Barrier::new(6), AtomicUsize::new(0));
        thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    start.wait();
                    if let Ok(guard) = acquire(&path, "next", 10_000_000, &limits_waiting(3)) {
                        assert_eq!(inside.fetch_add(1, Ordering::SeqCst), 0, "round {round}: two holders");
                        thread::park_timeout(Duration::from_millis(1));
                        inside.fetch_sub(1, Ordering::SeqCst);
                        guard.release().expect("still its own");
                    }
                });
            }
        });
    }
}
