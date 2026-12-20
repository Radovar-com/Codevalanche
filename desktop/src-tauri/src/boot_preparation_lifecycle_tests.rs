use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, ThreadId};
use std::time::Duration;
const WAIT: Duration = Duration::from_secs(1);
struct RuntimeProbe(Sender<ThreadId>);
impl Drop for RuntimeProbe {
    fn drop(&mut self) {
        let _ = self.0.send(thread::current().id());
    }
}
fn attempt(owner: &BootPreparationLifecycle) -> BootPreparationAttempt {
    owner
        .begin(BootPreparationScope::new(Duration::from_secs(2)))
        .unwrap()
}
fn scheduler(tx: Sender<BootMainTask>) -> impl FnOnce(BootMainTask) -> Result<(), String> + Send {
    move |task| tx.send(task).map_err(|_| "queue_closed".to_owned())
}
fn errors() -> (Arc<dyn Fn(String) + Send + Sync>, Receiver<String>) {
    let (tx, rx) = mpsc::channel();
    (
        Arc::new(move |error| {
            let _ = tx.send(error);
        }),
        rx,
    )
}

#[test]
fn healthy_boot_attaches_once_on_scheduled_caller_and_joins_its_worker() {
    let owner = BootPreparationLifecycle::default();
    let token = attempt(&owner);
    let deadline = token.scope().deadline();
    let (tasks, queue) = mpsc::channel();
    let (failure, failures) = errors();
    let attached = Arc::new(AtomicUsize::new(0));
    let count = attached.clone();
    owner
        .spawn(
            token,
            move |scope| {
                // The same attempt: its first phase can only move the deadline later.
                assert!(scope.deadline() >= deadline);
                Ok(7u8)
            },
            scheduler(tasks),
            move |value| {
                assert_eq!(value, 7);
                count.fetch_add(1, Ordering::AcqRel);
            },
            failure,
        )
        .unwrap();
    assert_eq!(attached.load(Ordering::Acquire), 0);
    queue.recv_timeout(WAIT).unwrap()();
    assert_eq!(
        owner.join_workers(),
        BootJoinReport {
            joined: 1,
            panicked: 0
        }
    );
    assert_eq!(attached.load(Ordering::Acquire), 1);
    assert!(failures.try_iter().next().is_none());
}

#[test]
fn close_during_preparation_cancels_captured_scope_and_never_schedules_runtime() {
    let owner = BootPreparationLifecycle::default();
    let token = attempt(&owner);
    let (entered, entry) = mpsc::channel();
    let (release, latch) = mpsc::channel();
    let (tasks, queue) = mpsc::channel();
    let (dropped, drops) = mpsc::channel();
    let (failure, failures) = errors();
    owner
        .spawn(
            token.clone(),
            move |scope| {
                entered.send(()).unwrap();
                latch.recv_timeout(WAIT).unwrap();
                assert!(scope.cancel.load(Ordering::Acquire));
                Ok(RuntimeProbe(dropped))
            },
            scheduler(tasks),
            |_| panic!("retired attach"),
            failure,
        )
        .unwrap();
    entry.recv_timeout(WAIT).unwrap();
    owner.close();
    assert!(token.scope().cancel.load(Ordering::Acquire));
    release.send(()).unwrap();
    assert_eq!(owner.join_workers().panicked, 0);
    assert!(queue.try_iter().next().is_none());
    assert_ne!(drops.recv_timeout(WAIT).unwrap(), thread::current().id());
    assert!(failures.try_iter().next().is_none());
}

#[test]
fn queued_late_completion_is_not_attached_or_dropped_on_the_main_caller() {
    let owner = BootPreparationLifecycle::default();
    let token = attempt(&owner);
    let (tasks, queue) = mpsc::channel();
    let (dropped, drops) = mpsc::channel();
    let (failure, _) = errors();
    owner
        .spawn(
            token,
            |_| Ok(RuntimeProbe(dropped)),
            scheduler(tasks),
            |_| panic!("retired attach"),
            failure,
        )
        .unwrap();
    let callback = queue.recv_timeout(WAIT).unwrap();
    owner.close();
    callback();
    assert_eq!(owner.join_workers().panicked, 0);
    assert_ne!(drops.recv_timeout(WAIT).unwrap(), thread::current().id());
}

#[test]
fn old_queued_completion_cannot_adopt_new_window_attempt() {
    let owner = BootPreparationLifecycle::default();
    let old = attempt(&owner);
    let (old_tasks, old_queue) = mpsc::channel();
    let (failure, _) = errors();
    let attached = Arc::new(AtomicUsize::new(0));
    let old_count = attached.clone();
    owner
        .spawn(
            old.clone(),
            |_| Ok(1u8),
            scheduler(old_tasks),
            move |_| {
                old_count.fetch_add(100, Ordering::AcqRel);
            },
            failure,
        )
        .unwrap();
    let old_callback = old_queue.recv_timeout(WAIT).unwrap();
    let fresh = attempt(&owner);
    old.scope().cancel();
    old_callback();
    let (tasks, queue) = mpsc::channel();
    let (failure, _) = errors();
    let new_count = attached.clone();
    owner
        .spawn(
            fresh.clone(),
            |_| Ok(2u8),
            scheduler(tasks),
            move |_| {
                new_count.fetch_add(1, Ordering::AcqRel);
            },
            failure,
        )
        .unwrap();
    queue.recv_timeout(WAIT).unwrap()();
    assert_eq!(owner.join_workers().panicked, 0);
    assert_eq!(attached.load(Ordering::Acquire), 1);
    assert!(fresh.is_current());
}

#[test]
fn expired_common_deadline_refuses_prepare_without_a_new_phase_budget() {
    let owner = BootPreparationLifecycle::default();
    let token = owner
        .begin(BootPreparationScope::new(Duration::ZERO))
        .unwrap();
    let called = Arc::new(AtomicUsize::new(0));
    let check = called.clone();
    let (failure, _) = errors();
    let result = owner.spawn(
        token,
        move |_| {
            check.fetch_add(1, Ordering::AcqRel);
            Ok(1u8)
        },
        |_| Ok(()),
        |_| {},
        failure,
    );
    assert_eq!(
        result,
        Err("boot_preparation_timed_out:window_prepare".into())
    );
    assert_eq!(called.load(Ordering::Acquire), 0);
}

#[test]
fn queue_failure_reclaims_runtime_on_the_owned_worker_and_preserves_phase() {
    let owner = BootPreparationLifecycle::default();
    let token = attempt(&owner);
    let (dropped, drops) = mpsc::channel();
    let (failure, failures) = errors();
    owner
        .spawn(
            token,
            |_| Ok(RuntimeProbe(dropped)),
            |_| Err("fixture_queue_closed".into()),
            |_| {},
            failure,
        )
        .unwrap();
    assert_eq!(owner.join_workers().panicked, 0);
    assert_eq!(
        failures.recv_timeout(WAIT).unwrap(),
        "boot_attach_schedule_failed:fixture_queue_closed"
    );
    assert_ne!(drops.recv_timeout(WAIT).unwrap(), thread::current().id());
}

#[test]
fn mandatory_version_refusal_is_not_changed_into_timeout_or_success() {
    let owner = BootPreparationLifecycle::default();
    let token = attempt(&owner);
    let (failure, failures) = errors();
    owner
        .spawn(
            token,
            |_| Err::<u8, _>("node_version_mismatch".into()),
            |_| panic!("failed prepare scheduled"),
            |_| {},
            failure,
        )
        .unwrap();
    assert_eq!(owner.join_workers().panicked, 0);
    assert_eq!(
        failures.recv_timeout(WAIT).unwrap(),
        "node_version_mismatch"
    );
}

#[test]
fn drop_of_window_owner_cancels_and_joins_a_cooperative_pending_preparation() {
    let owner = BootPreparationLifecycle::default();
    let token = attempt(&owner);
    let captured = token.scope().clone();
    let (entered, entry) = mpsc::channel();
    let (finished, finish) = mpsc::channel();
    let (failure, _) = errors();
    owner
        .spawn(
            token,
            move |scope| {
                entered.send(()).unwrap();
                while scope.remaining("fixture_pending").is_ok() {
                    thread::yield_now();
                }
                finished.send(()).unwrap();
                Err::<u8, _>("fixture_cancelled".into())
            },
            |_| Ok(()),
            |_| {},
            failure,
        )
        .unwrap();
    entry.recv_timeout(WAIT).unwrap();
    drop(owner);
    assert!(captured.cancel.load(Ordering::Acquire));
    finish.recv_timeout(WAIT).unwrap();
}

// Ș5, 28 Nov 2026: the budget is idle time without progress. A preparation
// that stalls inside one phase still lets the window attach run out.
#[test]
fn a_preparation_that_stalls_in_one_phase_runs_out_without_progress() {
    let owner = BootPreparationLifecycle::default();
    let token = owner
        .begin(BootPreparationScope::new(Duration::from_millis(80)))
        .unwrap();
    let watched = token.scope().clone();
    let (entered, entry) = mpsc::channel();
    let (release, latch) = mpsc::channel();
    let (tasks, queue) = mpsc::channel();
    let (failure, failures) = errors();
    owner
        .spawn(
            token,
            move |scope| {
                let first = scope.remaining("fixture_phase_one").unwrap();
                entered.send(first).unwrap();
                latch.recv_timeout(WAIT).unwrap();
                Ok(1u8)
            },
            scheduler(tasks),
            |_| panic!("expired phase attached"),
            failure,
        )
        .unwrap();
    assert!(entry.recv_timeout(WAIT).unwrap() <= Duration::from_millis(80));
    while std::time::Instant::now() < watched.deadline() {
        thread::yield_now();
    }
    release.send(()).unwrap();
    assert_eq!(owner.join_workers().panicked, 0);
    assert!(queue.try_iter().next().is_none());
    assert_eq!(
        failures.recv_timeout(WAIT).unwrap(),
        "boot_preparation_timed_out:window_attach"
    );
}

#[test]
fn another_window_owner_cannot_register_a_captured_attempt() {
    let first = BootPreparationLifecycle::default();
    let second = BootPreparationLifecycle::default();
    let token = attempt(&first);
    let (failure, _) = errors();
    let result = second.spawn(
        token.clone(),
        |_| Ok(1u8),
        |_| panic!("foreign owner scheduled"),
        |_| {},
        failure,
    );
    assert_eq!(
        result,
        Err("boot_preparation_cancelled:window_prepare".into())
    );
    assert!(token.is_current());
}

#[test]
fn teardown_cancels_first_and_stops_resources_before_joining_optional_work() {
    let owner = BootPreparationLifecycle::default();
    let token = attempt(&owner);
    let captured = token.scope().clone();
    let stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let worker_stopped = stopped.clone();
    let (entered, entry) = mpsc::channel();
    let (observed, observation) = mpsc::channel();
    let (failure, _) = errors();
    owner
        .spawn(
            token,
            move |scope| {
                entered.send(()).unwrap();
                while !worker_stopped.load(Ordering::Acquire)
                    && std::time::Instant::now() < scope.deadline()
                {
                    thread::yield_now();
                }
                observed
                    .send(worker_stopped.load(Ordering::Acquire))
                    .unwrap();
                Ok(())
            },
            |_| panic!("closing worker scheduled"),
            |_| {},
            failure,
        )
        .unwrap();
    entry.recv_timeout(WAIT).unwrap();
    let report = owner.shutdown_after(|| {
        assert!(captured.cancel.load(Ordering::Acquire));
        stopped.store(true, Ordering::Release);
    });
    assert_eq!(report.panicked, 0);
    assert!(
        observation.recv_timeout(WAIT).unwrap(),
        "resource stop must precede optional joins"
    );
}

#[test]
fn clone_of_same_scope_is_not_a_fresh_restart_and_does_not_retire_current() {
    let owner = BootPreparationLifecycle::default();
    let active = attempt(&owner);
    assert_eq!(
        owner.begin(active.scope().clone()).err().as_deref(),
        Some("boot_preparation_scope_reused")
    );
    assert!(active.is_current());
}
#[test]
fn already_cancelled_scope_is_refused_without_poisoning_a_fresh_attempt() {
    let owner = BootPreparationLifecycle::default();
    let cancelled = BootPreparationScope::new(WAIT);
    cancelled.cancel();
    assert_eq!(
        owner.begin(cancelled).err().as_deref(),
        Some("boot_preparation_cancelled:window_prepare")
    );
    assert!(attempt(&owner).is_current());
}
