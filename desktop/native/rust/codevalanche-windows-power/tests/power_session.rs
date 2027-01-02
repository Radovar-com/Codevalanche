use codevalanche_windows_power::{
    advance_session, build_hold, build_status, clear_interruption, pending_interruption,
    read_ledger, write_ledger, HostRequest, LidCloseAction, PowerLedger, SessionEffect,
};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn fixture() -> PathBuf {
    /// Two tests that start in the same tick of the clock must not share, and remove, one folder.
    static FIXTURES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codevalanche-windows-power-{}-{nonce}-{}",
        std::process::id(),
        FIXTURES.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    fs::create_dir(&root).expect("fixture");
    root
}

#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn parse(request: &str) -> HostRequest {
    serde_json::from_str(request).expect("request")
}

#[test]
fn a_hold_for_zero_tasks_never_holds() {
    let step = advance_session(
        &PowerLedger::default(),
        &parse(r#"{"type":"hold","activeTaskCount":0}"#),
    );
    assert_eq!(step.effect, SessionEffect::None);
    assert!(!step.ledger.held);
}

#[test]
fn the_first_qualifying_task_acquires_and_the_second_does_not_reacquire() {
    let first = advance_session(
        &PowerLedger::default(),
        &parse(r#"{"type":"hold","activeTaskCount":1}"#),
    );
    assert_eq!(
        first.effect,
        SessionEffect::AcquireHold {
            active_task_count: 1
        }
    );
    assert!(first.ledger.held);

    let second = advance_session(&first.ledger, &parse(r#"{"type":"hold","activeTaskCount":2}"#));
    assert_eq!(second.effect, SessionEffect::None);
    assert!(second.ledger.held);
    assert_eq!(second.ledger.active_task_count, 2);
}

#[test]
fn work_ending_releases_immediately() {
    let held = advance_session(
        &PowerLedger::default(),
        &parse(r#"{"type":"hold","activeTaskCount":3}"#),
    );
    let drained = advance_session(&held.ledger, &parse(r#"{"type":"hold","activeTaskCount":0}"#));
    assert_eq!(drained.effect, SessionEffect::ReleaseHold);
    assert!(!drained.ledger.held);

    let explicit = advance_session(&held.ledger, &parse(r#"{"type":"release"}"#));
    assert_eq!(explicit.effect, SessionEffect::ReleaseHold);
    assert!(!explicit.ledger.held);
}

#[test]
fn shutdown_releases_and_stops() {
    let held = advance_session(
        &PowerLedger::default(),
        &parse(r#"{"type":"hold","activeTaskCount":1}"#),
    );
    let step = advance_session(&held.ledger, &parse(r#"{"type":"shutdown"}"#));
    assert_eq!(step.effect, SessionEffect::ReleaseHold);
    assert!(step.stop);
}

#[test]
fn a_suspend_with_no_work_is_not_an_interruption() {
    let step = advance_session(
        &PowerLedger::default(),
        &parse(r#"{"type":"note-suspend","atMs":1000}"#),
    );
    assert!(!step.ledger.unreconciled_suspend);
    assert!(pending_interruption(&step.ledger).is_none());
}

#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn a_suspend_during_work_is_reported_once_and_never_claims_execution() {
    let held = advance_session(
        &PowerLedger::default(),
        &parse(r#"{"type":"hold","activeTaskCount":2}"#),
    );
    let suspended = advance_session(
        &held.ledger,
        &parse(r#"{"type":"note-suspend","atMs":1000}"#),
    );
    let resumed = advance_session(
        &suspended.ledger,
        &parse(r#"{"type":"note-resume","atMs":5000}"#),
    );

    let interruption = pending_interruption(&resumed.ledger).expect("interruption");
    assert_eq!(interruption.suspended_at_ms, 1000);
    assert_eq!(interruption.resumed_at_ms, Some(5000));
    assert_eq!(interruption.active_task_count_at_suspend, 2);
    assert!(!interruption.executed_while_suspended);

    let reconciled = clear_interruption(&resumed.ledger);
    assert!(pending_interruption(&reconciled).is_none());
}

#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn an_interruption_survives_a_process_that_never_came_back() {
    let root = fixture();
    let path = root.join("power-ledger.json");
    let held = advance_session(
        &PowerLedger::default(),
        &parse(r#"{"type":"hold","activeTaskCount":1}"#),
    );
    let suspended = advance_session(
        &held.ledger,
        &parse(r#"{"type":"note-suspend","atMs":42}"#),
    );
    write_ledger(&path, &suspended.ledger).expect("write");

    let reloaded = read_ledger(&path);
    let interruption = pending_interruption(&reloaded).expect("interruption");
    assert_eq!(interruption.suspended_at_ms, 42);
    assert_eq!(interruption.resumed_at_ms, None);
    assert!(!interruption.executed_while_suspended);

    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn a_corrupt_ledger_reads_as_nothing_recorded_rather_than_failing_the_launch() {
    let root = fixture();
    let path = root.join("power-ledger.json");
    fs::write(&path, "{not json").expect("corrupt");
    assert_eq!(read_ledger(&path), PowerLedger::default());
    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
#[expect(clippy::indexing_slicing, reason = "serde_json::Value immutable key indexing returns Null for a missing key; assertions report mismatches")]
fn every_emitted_envelope_disclaims_the_authority_windows_never_granted() {
    let held = advance_session(
        &PowerLedger::default(),
        &parse(r#"{"type":"hold","activeTaskCount":1}"#),
    );
    for envelope in [
        serde_json::to_value(build_hold(&held.ledger)).expect("hold json"),
        serde_json::to_value(build_status(&held.ledger)).expect("status json"),
    ] {
        assert_eq!(envelope["scope"], "system_required_only");
        assert_eq!(envelope["preventsIdleSleep"], true);
        assert_eq!(envelope["preventsDisplaySleep"], false);
        assert_eq!(envelope["overridesManualSleep"], false);
        assert_eq!(envelope["overridesLidClose"], false);
        assert_eq!(envelope["overridesShutdown"], false);
        assert_eq!(envelope["overridesLowBattery"], false);
        assert_eq!(envelope["overridesPolicy"], false);
        assert_eq!(envelope["executesWhileSuspended"], false);
    }
}

#[test]
fn hibernate_and_shutdown_are_never_reported_as_lid_close_continuation() {
    assert!(LidCloseAction::DoNothing.allows_continued_work());
    for action in [
        LidCloseAction::Sleep,
        LidCloseAction::Hibernate,
        LidCloseAction::ShutDown,
        LidCloseAction::Unreadable,
    ] {
        assert!(!action.allows_continued_work(), "{}", action.as_str());
    }
    assert_eq!(LidCloseAction::from_windows_index(0), LidCloseAction::DoNothing);
    assert_eq!(LidCloseAction::from_windows_index(1), LidCloseAction::Sleep);
    assert_eq!(LidCloseAction::from_windows_index(2), LidCloseAction::Hibernate);
    assert_eq!(LidCloseAction::from_windows_index(3), LidCloseAction::ShutDown);
    assert_eq!(
        LidCloseAction::from_windows_index(9),
        LidCloseAction::Unreadable
    );
}
