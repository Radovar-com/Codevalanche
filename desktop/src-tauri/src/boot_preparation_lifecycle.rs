//! Window-owned preparation lifetime, with one canonical scope per attempt.
#![forbid(unsafe_code)]
use crate::bootstrap::BootPreparationScope;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

type CurrentAttempt = Arc<Mutex<Option<BootPreparationScope>>>;
pub type BootMainTask = Box<dyn FnOnce() + Send + 'static>;
#[derive(Default, Debug, PartialEq, Eq)]
pub struct BootJoinReport {
    pub joined: usize,
    pub panicked: usize,
}
#[derive(Default)]
pub struct BootPreparationLifecycle {
    current: CurrentAttempt,
    closed: Arc<AtomicBool>,
    workers: Mutex<Vec<JoinHandle<()>>>,
}
#[derive(Clone)]
pub struct BootPreparationAttempt {
    scope: BootPreparationScope,
    current: CurrentAttempt,
    closed: Arc<AtomicBool>,
}
impl BootPreparationLifecycle {
    pub fn begin(&self, scope: BootPreparationScope) -> Result<BootPreparationAttempt, String> {
        let mut current = self
            .current
            .lock()
            .map_err(|_| "boot_preparation_lifecycle_poisoned")?;
        if self.closed.load(Ordering::Acquire) {
            return Err("boot_preparation_lifecycle_closed".into());
        }
        if scope.cancel.load(Ordering::Acquire) {
            return Err("boot_preparation_cancelled:window_prepare".into());
        }
        if current
            .as_ref()
            .is_some_and(|old| Arc::ptr_eq(&old.cancel, &scope.cancel))
        {
            return Err("boot_preparation_scope_reused".into());
        }
        if let Some(old) = current.take() {
            old.cancel();
        }
        *current = Some(scope.clone());
        Ok(BootPreparationAttempt {
            scope,
            current: self.current.clone(),
            closed: self.closed.clone(),
        })
    }
    /// Publish cancellation before callers stop or join any potentially blocking resource.
    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        if let Some(scope) = self
            .current
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
        {
            scope.cancel();
        }
    }
    pub fn spawn<T, P, S, A>(
        &self,
        attempt: BootPreparationAttempt,
        prepare: P,
        schedule: S,
        attach: A,
        on_failure: Arc<dyn Fn(String) + Send + Sync>,
    ) -> Result<(), String>
    where
        T: Send + 'static,
        P: FnOnce(&BootPreparationScope) -> Result<T, String> + Send + 'static,
        S: FnOnce(BootMainTask) -> Result<(), String> + Send + 'static,
        A: FnOnce(T) + Send + 'static,
    {
        // Registration and cleanup cannot race past each other. The worker owns only the
        // attempt token, never the lifecycle that owns its own JoinHandle.
        let mut workers = self
            .workers
            .lock()
            .map_err(|_| "boot_preparation_workers_poisoned")?;
        if !Arc::ptr_eq(&attempt.current, &self.current) || !attempt.is_current() {
            return Err("boot_preparation_cancelled:window_prepare".into());
        }
        attempt.scope.remaining("window_prepare")?;
        let worker = std::thread::Builder::new()
            .name("codevalanche-boot-preparation".into())
            .spawn(move || {
                if !attempt.is_current() {
                    return;
                }
                if let Err(error) = attempt.scope.remaining("window_prepare") {
                    fail(&attempt, error, &on_failure);
                    return;
                }
                let prepared = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    prepare(&attempt.scope)
                }))
                .unwrap_or_else(|_| Err("boot_preparation_panicked:window_prepare".into()));
                let runtime = match prepared {
                    Ok(runtime) => runtime,
                    Err(error) => {
                        fail(&attempt, error, &on_failure);
                        return;
                    }
                };
                if !attempt.is_current() {
                    drop(runtime);
                    return;
                }
                if let Err(error) = attempt.scope.remaining("window_attach") {
                    fail(&attempt, error, &on_failure);
                    drop(runtime);
                    return;
                }
                let pending = Arc::new(PendingRuntime::new(runtime));
                let queued = pending.clone();
                let captured = attempt.clone();
                let task: BootMainTask =
                    Box::new(move || queued.attach_if_current(&captured, attach));
                let scheduled =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| schedule(task)))
                        .unwrap_or_else(|_| Err("scheduler_panicked".into()));
                if let Err(error) = scheduled {
                    fail(
                        &attempt,
                        format!("boot_attach_schedule_failed:{error}"),
                        &on_failure,
                    );
                }
                if let Err((unclaimed, error)) = pending.wait(&attempt) {
                    fail(&attempt, error, &on_failure);
                    // Unclaimed resources are cleaned by this owned worker, never by the main callback.
                    drop(unclaimed);
                }
            })
            .map_err(|error| format!("boot_preparation_worker_spawn_failed:{error}"))?;
        workers.push(worker);
        Ok(())
    }
    /// The existing bounded teardown calls this after proxy/sidecar shutdown.
    /// Already blocked kernel I/O still requires its native owner's settlement.
    pub fn join_workers(&self) -> BootJoinReport {
        let handles = std::mem::take(
            &mut *self
                .workers
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
        );
        let mut report = BootJoinReport::default();
        for handle in handles {
            report.joined += 1;
            if handle.join().is_err() {
                report.panicked += 1;
            }
        }
        report
    }
}
impl Drop for BootPreparationLifecycle {
    fn drop(&mut self) {
        self.close();
        let _ = self.join_workers();
    }
}
impl BootPreparationAttempt {
    #[cfg(test)]
    pub fn scope(&self) -> &BootPreparationScope {
        &self.scope
    }
    pub fn is_current(&self) -> bool {
        !self.closed.load(Ordering::Acquire)
            && !self.scope.cancel.load(Ordering::Acquire)
            && self.current.lock().ok().is_some_and(|current| {
                current
                    .as_ref()
                    .is_some_and(|scope| Arc::ptr_eq(&scope.cancel, &self.scope.cancel))
            })
    }
}
fn fail(
    attempt: &BootPreparationAttempt,
    error: String,
    on_failure: &Arc<dyn Fn(String) + Send + Sync>,
) {
    let report = attempt.is_current();
    attempt.scope.cancel();
    if report {
        on_failure(error);
    }
}
struct PendingRuntime<T> {
    value: Mutex<Option<T>>,
    claimed: AtomicBool,
    wake: Condvar,
}
impl<T> PendingRuntime<T> {
    fn new(runtime: T) -> Self {
        Self {
            value: Mutex::new(Some(runtime)),
            claimed: AtomicBool::new(false),
            wake: Condvar::new(),
        }
    }
    fn attach_if_current(&self, attempt: &BootPreparationAttempt, attach: impl FnOnce(T)) {
        let Ok(mut value) = self.value.lock() else {
            return;
        };
        if !attempt.is_current() || attempt.scope.remaining("window_attach").is_err() {
            self.wake.notify_all();
            return;
        }
        let Some(runtime) = value.take() else { return };
        self.claimed.store(true, Ordering::Release);
        self.wake.notify_all();
        drop(value);
        attach(runtime);
    }
    fn wait(&self, attempt: &BootPreparationAttempt) -> Result<(), (Option<T>, String)> {
        let mut value = match self.value.lock() {
            Ok(value) => value,
            Err(error) => return Err((error.into_inner().take(), "boot_handoff_poisoned".into())),
        };
        loop {
            if self.claimed.load(Ordering::Acquire) {
                return Ok(());
            }
            if !attempt.is_current() {
                return Err((
                    value.take(),
                    "boot_preparation_cancelled:window_attach".into(),
                ));
            }
            let remaining = match attempt.scope.remaining("window_attach") {
                Ok(remaining) => remaining,
                Err(error) => return Err((value.take(), error)),
            };
            // Same absolute deadline, with a short cancellation checkpoint, not a new phase budget.
            value = match self
                .wake
                .wait_timeout(value, remaining.min(Duration::from_millis(50)))
            {
                Ok((value, _)) => value,
                Err(error) => {
                    return Err((error.into_inner().0.take(), "boot_handoff_poisoned".into()))
                }
            };
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;
    use std::time::Duration;
    #[test]
    fn close_withdraws_captured_scope_without_replacing_its_deadline() {
        let owner = BootPreparationLifecycle::default();
        let attempt = owner
            .begin(BootPreparationScope::new(Duration::from_secs(1)))
            .unwrap();
        let captured = attempt.scope().clone();
        owner.close();
        assert!(captured.cancel.load(Ordering::Acquire));
        assert_eq!(captured.deadline(), attempt.scope().deadline());
        assert!(!attempt.is_current());
    }
    #[test]
    fn restart_retires_only_old_scope_and_old_cleanup_cannot_revoke_new_attempt() {
        let owner = BootPreparationLifecycle::default();
        let old = owner
            .begin(BootPreparationScope::new(Duration::from_secs(1)))
            .unwrap();
        let new = owner
            .begin(BootPreparationScope::new(Duration::from_secs(2)))
            .unwrap();
        assert!(old.scope().cancel.load(Ordering::Acquire));
        assert!(!new.scope().cancel.load(Ordering::Acquire));
        assert!(!Arc::ptr_eq(&old.scope().cancel, &new.scope().cancel));
        assert!(new.scope().deadline() > old.scope().deadline());
        old.scope().cancel();
        assert!(new.is_current());
    }
    #[test]
    fn closed_window_lifecycle_refuses_another_boot_attempt() {
        let owner = BootPreparationLifecycle::default();
        owner.close();
        assert!(owner
            .begin(BootPreparationScope::new(Duration::from_secs(1)))
            .is_err());
    }
}

#[cfg(test)]
#[path = "boot_preparation_lifecycle_tests.rs"]
mod lifecycle_tests;

impl BootPreparationLifecycle {
    pub fn shutdown_after(&self, stop_resources: impl FnOnce()) -> BootJoinReport {
        self.close();
        stop_resources();
        self.join_workers()
    }
}
