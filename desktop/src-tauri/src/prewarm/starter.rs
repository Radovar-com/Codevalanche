//! Owns the optional discovery starter and transfers its handle without joining
//! on the healthy attach path. The parent supplies the boot cancellation scope.
use super::{
    cancel_pending_worker_io, continuation::BACKGROUND_LIMIT, FinishedPrewarm, PathBuf, Prewarm,
    PrewarmReport,
};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread::{self, JoinHandle};
use std::time::Instant;

pub(super) struct PreparationScope {
    cancel: Arc<AtomicBool>,
    deadline: Instant,
    abandoned: AtomicBool,
    ready_at: Mutex<Option<Instant>>,
}
impl PreparationScope {
    pub(super) fn should_stop(&self) -> bool {
        let now = Instant::now();
        self.cancel.load(Ordering::Acquire)
            || self.abandoned.load(Ordering::Acquire)
            || now >= self.deadline
            || self
                .ready_at
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some_and(|at| now.saturating_duration_since(at) >= BACKGROUND_LIMIT)
    }
    fn mark_readiness(&self, ready: bool) {
        if !ready {
            self.abandoned.store(true, Ordering::Release);
            return;
        }
        self.ready_at
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_insert_with(Instant::now);
    }
    fn remaining(&self) -> std::time::Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }
}

/// Exactly one starter handle. Drop retains cleanup, including a blocked starter;
/// it never detaches a thread in order to report an artificial timeout.
pub struct PrewarmStarter {
    worker: Option<JoinHandle<Option<Prewarm>>>,
    scope: Arc<PreparationScope>,
}
impl PrewarmStarter {
    pub fn spawn(app_root: PathBuf, cancel: Arc<AtomicBool>, deadline: Instant) -> Self {
        Self::spawn_with(cancel, deadline, move |scope| {
            super::start_with_residency_rule_scoped(
                &app_root,
                Arc::new(super::OsCandidateOpener),
                super::DiscoveryLimits::production(),
                super::MAX_FINISH_WAIT,
                &super::OsDirectoryEnumerator,
                super::measured_residency_rule(),
                Some(scope),
            )
        })
    }
    pub(super) fn spawn_with(
        cancel: Arc<AtomicBool>,
        deadline: Instant,
        start: impl FnOnce(Arc<PreparationScope>) -> Option<Prewarm> + Send + 'static,
    ) -> Self {
        let scope = Arc::new(PreparationScope {
            cancel,
            deadline,
            abandoned: AtomicBool::new(false),
            ready_at: Mutex::new(None),
        });
        let worker_scope = scope.clone();
        Self {
            worker: thread::Builder::new()
                .name("prewarm-starter".into())
                .spawn(move || {
                    if worker_scope.should_stop() {
                        None
                    } else {
                        start(worker_scope)
                    }
                })
                .ok(),
            scope,
        }
    }
    /// A pending starter remains owned by the returned cleanup. None is unknown,
    /// disabled or absent; it is never a fabricated successful zero-file report.
    pub fn handoff(mut self, ready: bool) -> (Option<PrewarmReport>, PrewarmCleanup) {
        self.scope.mark_readiness(ready);
        if self.worker.as_ref().is_none_or(JoinHandle::is_finished) {
            let prewarm = self
                .worker
                .take()
                .and_then(|worker| worker.join().ok())
                .flatten();
            if let Some(mut prewarm) = prewarm {
                prewarm.finish_wait = prewarm.finish_wait.min(self.scope.remaining());
                let FinishedPrewarm { report, cleanup } =
                    prewarm.finish_after_readiness(ready && !self.scope.should_stop());
                return (Some(report), cleanup);
            }
            (None, PrewarmCleanup::default())
        } else {
            (
                None,
                PrewarmCleanup {
                    starters: vec![self],
                    workers: Vec::new(),
                    cancel: None,
                },
            )
        }
    }
    fn request_stop(&self) {
        if let Some(worker) = &self.worker {
            self.scope.abandoned.store(true, Ordering::Release);
            let _ = cancel_pending_worker_io(std::slice::from_ref(worker));
        }
    }
    fn shutdown(&mut self) {
        self.request_stop();
        if let Some(worker) = self.worker.take() {
            // If discovery returned readers after cancellation, their Prewarm
            // still owns them and its Drop cancels/joins them before we return.
            drop(worker.join().ok().flatten());
        }
    }
}
impl Drop for PrewarmStarter {
    fn drop(&mut self) {
        self.shutdown()
    }
}

#[derive(Default)]
pub struct PrewarmCleanup {
    pub(super) workers: Vec<JoinHandle<()>>,
    pub(super) cancel: Option<Arc<AtomicBool>>,
    pub(super) starters: Vec<PrewarmStarter>,
}
impl PrewarmCleanup {
    pub fn adopt_starter(starter: PrewarmStarter, ready: bool) -> (Option<PrewarmReport>, Self) {
        starter.handoff(ready)
    }
    pub fn is_idle(&self) -> bool {
        // An uncollected starter can own live readers in its return value.
        self.starters.is_empty() && self.workers.iter().all(JoinHandle::is_finished)
    }
    pub fn shutdown(&mut self) {
        if let Some(cancel) = &self.cancel {
            cancel.store(true, Ordering::Release)
        }
        for starter in &self.starters {
            starter.request_stop()
        }
        let _ = cancel_pending_worker_io(&self.workers);
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
        for mut starter in self.starters.drain(..) {
            starter.shutdown();
        }
    }
}
impl Drop for PrewarmCleanup {
    fn drop(&mut self) {
        self.shutdown()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn cvx015_pending_starter_handoff_does_not_wait_before_healthy_attach() {
        let cancel = Arc::new(AtomicBool::new(false));
        let (entered_tx, entered_rx) = mpsc::sync_channel(1);
        let (release_tx, release_rx) = mpsc::channel();
        let starter = PrewarmStarter::spawn_with(
            cancel.clone(),
            Instant::now() + Duration::from_secs(2),
            move |_| {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                None
            },
        );
        entered_rx.recv().unwrap();
        let (attached_tx, attached_rx) = mpsc::channel();
        let releaser = thread::spawn(move || {
            let attached_before_release =
                attached_rx.recv_timeout(Duration::from_millis(40)).is_ok();
            release_tx.send(()).unwrap();
            attached_before_release
        });
        let (report, mut cleanup) = PrewarmCleanup::adopt_starter(starter, true);
        attached_tx.send(()).unwrap();
        assert!(
            releaser.join().unwrap(),
            "healthy attach waited for optional discovery"
        );
        assert!(
            report.is_none(),
            "pending discovery cannot fabricate a zero-file report"
        );
        assert!(
            !cleanup.is_idle(),
            "cleanup must keep the pending starter owner"
        );
        cleanup.shutdown();
        assert!(cleanup.is_idle());
        assert!(
            !cancel.load(Ordering::Acquire),
            "stopping optional prewarm cannot cancel mandatory boot work"
        );
    }

    #[test]
    fn cvx015_cancelled_or_already_spent_common_deadline_cannot_start_discovery() {
        for expired in [false, true] {
            let cancel = Arc::new(AtomicBool::new(!expired));
            let deadline = if expired {
                Instant::now() - Duration::from_millis(1)
            } else {
                Instant::now() + Duration::from_secs(2)
            };
            let called = Arc::new(AtomicBool::new(false));
            let invoked = called.clone();
            let starter = PrewarmStarter::spawn_with(cancel.clone(), deadline, move |_| {
                invoked.store(true, Ordering::Release);
                None
            });
            let (report, mut cleanup) = starter.handoff(true);
            cleanup.shutdown();
            assert!(report.is_none());
            assert!(!called.load(Ordering::Acquire));
            assert_eq!(
                cancel.load(Ordering::Acquire),
                !expired,
                "optional cleanup rewrote the parent scope"
            );
        }
    }

    #[test]
    fn cvx015_close_or_common_deadline_during_real_discovery_prevents_late_readers() {
        use super::super::{
            CandidateOpener, DirectoryEnumerator, DirectorySnapshot, DiscoveryLimits,
            OsCandidateOpener, OsDirectoryEnumerator, MAX_FINISH_WAIT,
        };
        struct HeldDirectory {
            entered: mpsc::SyncSender<()>,
            release: Mutex<Option<mpsc::Receiver<()>>>,
        }
        impl DirectoryEnumerator for HeldDirectory {
            fn enumerate(
                &self,
                path: &std::path::Path,
                entries: usize,
                bytes: usize,
            ) -> std::io::Result<DirectorySnapshot> {
                if let Some(release) = self.release.lock().unwrap().take() {
                    self.entered.send(()).unwrap();
                    release.recv().unwrap();
                }
                OsDirectoryEnumerator.enumerate(path, entries, bytes)
            }
        }
        for deadline_mode in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let app_root = root.path().to_owned();
            let standalone = app_root.join(".next/standalone");
            std::fs::create_dir_all(standalone.join("node_modules/next")).unwrap();
            std::fs::write(standalone.join("server.js"), b"fixture").unwrap();
            std::fs::write(standalone.join("node_modules/next/entry.js"), b"fixture").unwrap();
            let (entered_tx, entered_rx) = mpsc::sync_channel(1);
            let (release_tx, release_rx) = mpsc::channel();
            let directories = HeldDirectory {
                entered: entered_tx,
                release: Mutex::new(Some(release_rx)),
            };
            let cancel = Arc::new(AtomicBool::new(false));
            let call_root = app_root.clone();
            let deadline = Instant::now()
                + if deadline_mode {
                    Duration::from_millis(500)
                } else {
                    Duration::from_secs(2)
                };
            let starter = PrewarmStarter::spawn_with(cancel.clone(), deadline, move |scope| {
                super::super::start_with_residency_rule_scoped(
                    &call_root,
                    Arc::new(OsCandidateOpener) as Arc<dyn CandidateOpener>,
                    DiscoveryLimits::production(),
                    MAX_FINISH_WAIT,
                    &directories,
                    Arc::new(|_, _| false),
                    Some(scope),
                )
            });
            entered_rx.recv().unwrap();
            let (report, mut cleanup) = starter.handoff(true);
            assert!(report.is_none());
            if deadline_mode {
                thread::sleep(
                    deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(1),
                );
            } else {
                cancel.store(true, Ordering::Release);
            }
            release_tx.send(()).unwrap();
            cleanup.shutdown();
            assert_eq!(
                super::super::worker_activity_for_test(&app_root),
                (0, 0),
                "a late starter spawned readers after window cancellation"
            );
            assert!(cleanup.is_idle());
            assert_eq!(cancel.load(Ordering::Acquire), !deadline_mode);
        }
    }

    #[test]
    fn cvx015_old_cleanup_cannot_cancel_a_new_preparation_attempt() {
        let old = Arc::new(AtomicBool::new(false));
        let new = Arc::new(AtomicBool::new(false));
        let (a_tx, a_rx) = mpsc::sync_channel(1);
        let (a_release_tx, a_release_rx) = mpsc::channel();
        let (b_tx, b_rx) = mpsc::sync_channel(1);
        let (b_release_tx, b_release_rx) = mpsc::channel();
        let first = PrewarmStarter::spawn_with(
            old.clone(),
            Instant::now() + Duration::from_secs(2),
            move |_| {
                a_tx.send(()).unwrap();
                a_release_rx.recv().unwrap();
                None
            },
        );
        let second = PrewarmStarter::spawn_with(
            new.clone(),
            Instant::now() + Duration::from_secs(2),
            move |_| {
                b_tx.send(()).unwrap();
                b_release_rx.recv().unwrap();
                None
            },
        );
        a_rx.recv().unwrap();
        b_rx.recv().unwrap();
        let (_, mut old_cleanup) = first.handoff(true);
        let (_, mut new_cleanup) = second.handoff(true);
        old.store(true, Ordering::Release);
        a_release_tx.send(()).unwrap();
        old_cleanup.shutdown();
        assert!(!new.load(Ordering::Acquire));
        assert!(!new_cleanup.is_idle());
        b_release_tx.send(()).unwrap();
        new_cleanup.shutdown();
        assert!(new_cleanup.is_idle());
    }

    #[test]
    fn cvx015_background_and_boot_deadlines_do_not_reset_on_handoff() {
        let scope = PreparationScope {
            cancel: Arc::new(AtomicBool::new(false)),
            deadline: Instant::now() + Duration::from_secs(100),
            abandoned: AtomicBool::new(false),
            ready_at: Mutex::new(Some(Instant::now() - Duration::from_secs(31))),
        };
        assert!(
            scope.should_stop(),
            "handoff extended the existing background lifetime"
        );
        scope.mark_readiness(true);
        assert!(
            scope.should_stop(),
            "repeated readiness reset the previous deadline"
        );
        assert!(!scope.cancel.load(Ordering::Acquire));
    }
}

#[cfg(test)]
mod healthy_starter_tests {
    use super::*;
    use std::time::Duration;
    #[test]
    fn cvx015_finished_real_starter_reports_observed_work_and_keeps_parent_scope() {
        let root = tempfile::tempdir().unwrap();
        let standalone = root.path().join(".next/standalone");
        std::fs::create_dir_all(standalone.join("node_modules/next")).unwrap();
        std::fs::write(standalone.join("server.js"), b"fixture server").unwrap();
        std::fs::write(
            standalone.join("node_modules/next/entry.js"),
            b"fixture module",
        )
        .unwrap();
        let parent = Arc::new(AtomicBool::new(false));
        let starter = PrewarmStarter::spawn(
            root.path().to_owned(),
            parent.clone(),
            Instant::now() + Duration::from_secs(2),
        );
        let settle = Instant::now() + Duration::from_secs(1);
        while !starter.worker.as_ref().unwrap().is_finished() {
            assert!(
                Instant::now() < settle,
                "healthy fixture starter did not settle"
            );
            thread::yield_now();
        }
        let (report, mut cleanup) = starter.handoff(true);
        let report = report.expect("finished starter must return its actual report");
        assert!(report.discovered_files >= 1);
        assert!(report.candidate_bytes >= 14);
        cleanup.shutdown();
        assert!(cleanup.is_idle());
        assert!(!parent.load(Ordering::Acquire));
        assert_eq!(super::super::worker_activity_for_test(root.path()).0, 0);
    }
}

#[cfg(test)]
mod absent_starter_tests {
    use super::*;
    use std::time::Duration;
    #[test]
    fn cvx015_optional_starter_unavailable_does_not_fabricate_pending_or_cancel_parent() {
        let cancel = Arc::new(AtomicBool::new(false));
        let starter = PrewarmStarter {
            worker: None,
            scope: Arc::new(PreparationScope {
                cancel: cancel.clone(),
                deadline: Instant::now() + Duration::from_secs(2),
                abandoned: AtomicBool::new(false),
                ready_at: Mutex::new(None),
            }),
        };
        let (report, mut cleanup) = starter.handoff(true);
        assert!(report.is_none());
        assert!(cleanup.is_idle());
        cleanup.shutdown();
        assert!(!cancel.load(Ordering::Acquire));
    }
}
