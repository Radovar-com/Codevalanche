use codevalanche_desktop_host_domain::cleanup::{
    CleanupSchedule, CleanupService, CleanupSignals, ScheduleDecision,
};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

#[derive(Default)]
struct Signals {
    disabled: AtomicBool,
    busy: AtomicU64,
    interactive: AtomicBool,
}
impl CleanupSignals for Signals {
    fn enabled(&self) -> bool {
        !self.disabled.load(Ordering::SeqCst)
    }
    fn interactive(&self) -> bool {
        self.interactive.load(Ordering::SeqCst)
    }
    fn requests_in_flight(&self) -> u64 {
        self.busy.load(Ordering::SeqCst)
    }
}

#[test]
fn startup_waits_for_interactive_or_ceiling_then_busy_postpones_without_losing_periodic_work() {
    let mut schedule = CleanupSchedule::after_boot(1_000);
    assert_eq!(
        schedule.poll(50_999, true, 0),
        ScheduleDecision::WaitUntil(51_000)
    );
    assert_eq!(
        schedule.poll(51_000, false, 0),
        ScheduleDecision::WaitUntil(126_000)
    );
    assert_eq!(
        schedule.poll(60_000, true, 1),
        ScheduleDecision::WaitUntil(360_000)
    );
    assert_eq!(
        schedule.poll(359_999, true, 0),
        ScheduleDecision::WaitUntil(360_000)
    );
    assert_eq!(schedule.poll(360_000, true, 0), ScheduleDecision::Run);
    schedule.finished(361_000);
    assert_eq!(
        schedule.poll(361_000, true, 0),
        ScheduleDecision::WaitUntil(21_961_000)
    );
    assert_eq!(schedule.poll(21_961_000, true, 0), ScheduleDecision::Run);
}

#[test]
fn noninteractive_studio_cannot_postpone_cleanup_forever() {
    let mut schedule = CleanupSchedule::after_boot(0);
    assert_eq!(
        schedule.poll(49_999, false, 0),
        ScheduleDecision::WaitUntil(50_000)
    );
    assert_eq!(
        schedule.poll(124_999, false, 0),
        ScheduleDecision::WaitUntil(125_000)
    );
    assert_eq!(schedule.poll(125_000, false, 0), ScheduleDecision::Run);
}

#[test]
fn manual_and_scheduled_owner_share_last_report_and_live_gates() {
    let worktree =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7");
    std::fs::create_dir_all(&worktree).unwrap();
    let profile = tempfile::tempdir_in(worktree).unwrap();
    let signals = Arc::new(Signals::default());
    let owner = CleanupService::new(profile.path().to_path_buf(), signals.clone()).unwrap();
    assert!(owner.last_report().is_none());
    signals.disabled.store(true, Ordering::SeqCst);
    assert!(owner.run_now(8_000_000_000_000).is_none());
    assert!(owner.last_report().is_none());
    signals.disabled.store(false, Ordering::SeqCst);
    let report = owner.run_now(8_000_000_000_000).unwrap();
    assert_eq!(report["categories"].as_array().unwrap().len(), 5);
    assert_eq!(owner.last_report(), Some(report));
    assert!(CleanupService::new("relative".into(), signals).is_err());
}
